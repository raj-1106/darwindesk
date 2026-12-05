import { randomBytes } from "node:crypto";
import { encodeAbiParameters, keccak256, parseAbi, zeroHash } from "viem";
import type { Account, Address, Hex, PublicClient, WalletClient } from "viem";
import type { IUniswapHookAdapter } from "../shared.ts";
import { requireLive } from "../guard.ts";
import type { CallOpts } from "../guard.ts";

const MIN_SQRT = 4295128739n + 1n;
const MAX_SQRT = 1461446703485210103287273052203988822378723970342n - 1n;

export const hookAbi = parseAbi([
  "function setAgentPolicy(address agent, bytes32 ensNode, uint128 maxSwapAmount, uint128 dailyLimit, bool guardianOverride)",
  "function pruneAgent(address agent)",
]);
export const swapRouterAbi = parseAbi([
  "function swap((address currency0,address currency1,uint24 fee,int24 tickSpacing,address hooks) key, (bool zeroForOne,int256 amountSpecified,uint160 sqrtPriceLimitX96) params, (bool takeClaims,bool settleUsingBurn) testSettings, bytes hookData) payable returns (int256)",
]);
// Typed data copied from contracts/test/audit/_setup.ts (SWAP_AUTH_TYPES) and the hook's SWAP_AUTH_TYPEHASH.
export const SWAP_AUTH_TYPES = {
  SwapAuth: [
    { name: "agent", type: "address" }, { name: "router", type: "address" }, { name: "poolId", type: "bytes32" },
    { name: "zeroForOne", type: "bool" }, { name: "amountSpecified", type: "int256" },
    { name: "sqrtPriceLimitX96", type: "uint160" }, { name: "nonce", type: "uint256" }, { name: "deadline", type: "uint256" },
  ],
} as const;

export interface DeskHookAdapter extends IUniswapHookAdapter {
  setAgentPolicy(agent: Address, ensNode: Hex, maxSwap: bigint, dailyLimit: bigint, opts?: CallOpts): Promise<Hex>;
  pruneAgent(agent: Address, opts?: CallOpts): Promise<Hex>;
  executeGuardedSwap(agent: Address, zeroForOne: boolean, amountSpecified: bigint, opts?: CallOpts): Promise<{ txHash: Hex; allowed: boolean; revertReason?: string }>;
}

export interface PoolKey { currency0: Address; currency1: Address; fee: number; tickSpacing: number; hooks: Address }

export interface UniswapHookAdapterOptions {
  publicClient: PublicClient;
  hook: Address;
  /** The hook's trusted router (e.g. PoolSwapTest). It pulls input tokens from the agent EOA that sends the swap. */
  router: Address;
  poolKey: PoolKey;
  /** Hook owner wallet: used ONLY for setAgentPolicy / pruneAgent. */
  ownerWallet?: WalletClient;
  /** Returns the AGENT's own account (never the owner's) for an agent address. Signs SwapAuth and sends the swap. */
  agentAccount?: (agent: Address) => Account | undefined;
  walletClientFor?: (account: Account) => WalletClient;
  env?: Record<string, string | undefined>;
}

export class UniswapHookAdapter implements DeskHookAdapter {
  private readonly o: UniswapHookAdapterOptions;
  constructor(o: UniswapHookAdapterOptions) { this.o = o; }
  private live(action: string, opts?: CallOpts) { requireLive(action, opts?.live, this.o.env ?? process.env); }

  private async ownerCall(functionName: "setAgentPolicy" | "pruneAgent", args: any[]): Promise<Hex> {
    const w = this.o.ownerWallet;
    if (!w?.account) throw new Error("owner wallet not configured");
    const { request } = await this.o.publicClient.simulateContract({ address: this.o.hook, abi: hookAbi, functionName, args, account: w.account } as any);
    const hash = await w.writeContract(request as any);
    const r = await this.o.publicClient.waitForTransactionReceipt({ hash });
    if (r.status !== "success") throw new Error(`${functionName} reverted: ${hash}`);
    return hash;
  }

  async setAgentPolicy(agent: Address, ensNode: Hex, maxSwap: bigint, dailyLimit: bigint, opts?: CallOpts): Promise<Hex> {
    this.live("setAgentPolicy", opts);
    return this.ownerCall("setAgentPolicy", [agent, ensNode, maxSwap, dailyLimit, false]);
  }

  async pruneAgent(agent: Address, opts?: CallOpts): Promise<Hex> {
    this.live("pruneAgent", opts);
    return this.ownerCall("pruneAgent", [agent]);
  }

  poolId(): Hex {
    const k = this.o.poolKey;
    return keccak256(encodeAbiParameters(
      [{ type: "address" }, { type: "address" }, { type: "uint24" }, { type: "int24" }, { type: "address" }],
      [k.currency0, k.currency1, k.fee, k.tickSpacing, k.hooks]));
  }

  /** hookData = abi.encode(agent, deadline, nonce, signature); signature is the AGENT's EIP-712 SwapAuth. */
  async buildHookData(account: Account, zeroForOne: boolean, amountSpecified: bigint, chainId: number, deadline: bigint): Promise<Hex> {
    const nonce = BigInt(`0x${randomBytes(16).toString("hex")}`);
    const sqrtPriceLimitX96 = zeroForOne ? MIN_SQRT : MAX_SQRT;
    const signature = await (account as any).signTypedData({
      domain: { name: "AgentGuardHook", version: "1", chainId, verifyingContract: this.o.hook },
      types: SWAP_AUTH_TYPES, primaryType: "SwapAuth",
      message: { agent: account.address, router: this.o.router, poolId: this.poolId(), zeroForOne, amountSpecified, sqrtPriceLimitX96, nonce, deadline },
    });
    return encodeAbiParameters([{ type: "address" }, { type: "uint256" }, { type: "uint256" }, { type: "bytes" }],
      [account.address, deadline, nonce, signature]);
  }

  /** txHash === zeroHash with allowed=false means the swap was rejected in simulation and nothing was broadcast. */
  async executeGuardedSwap(agent: Address, zeroForOne: boolean, amountSpecified: bigint, opts?: CallOpts) {
    this.live("executeGuardedSwap", opts);
    if (amountSpecified >= 0n) throw new Error("exact-input only: amountSpecified must be negative");
    const account = this.o.agentAccount?.(agent);
    if (!account || account.address.toLowerCase() !== agent.toLowerCase()) throw new Error(`no agent key configured for ${agent}`);
    if (account.address.toLowerCase() === this.o.ownerWallet?.account?.address.toLowerCase()) throw new Error("agent key must differ from the owner key");
    const wallet = this.o.walletClientFor?.(account);
    if (!wallet) throw new Error("walletClientFor not configured");
    const chainId = await this.o.publicClient.getChainId();
    const block = await this.o.publicClient.getBlock();
    const hookData = await this.buildHookData(account, zeroForOne, amountSpecified, chainId, block.timestamp + 240n); // hook caps validity at 300s
    const args = [this.o.poolKey, { zeroForOne, amountSpecified, sqrtPriceLimitX96: zeroForOne ? MIN_SQRT : MAX_SQRT },
      { takeClaims: false, settleUsingBurn: false }, hookData] as const;
    let request: any;
    try {
      ({ request } = await this.o.publicClient.simulateContract({ address: this.o.router, abi: swapRouterAbi, functionName: "swap", args, account } as any));
    } catch (e: any) {
      return { txHash: zeroHash as Hex, allowed: false, revertReason: e?.cause?.reason ?? e?.cause?.data?.errorName ?? e?.shortMessage ?? String(e) };
    }
    const txHash = await wallet.writeContract(request);
    const r = await this.o.publicClient.waitForTransactionReceipt({ hash: txHash });
    return r.status === "success" ? { txHash, allowed: true } : { txHash, allowed: false, revertReason: "reverted on chain" };
  }
}
