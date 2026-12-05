import assert from "node:assert/strict";
import {
  type Address,
  type Hex,
  concat,
  encodeAbiParameters,
  getContractAddress,
  keccak256,
  toFunctionSelector,
  zeroAddress,
  zeroHash,
} from "viem";

export const CREATE2_DEPLOYER: Address = "0x4e59b44847b379578588920cA78FbF26c0B4956C";
const CREATE2_RUNTIME: Hex =
  "0x7fffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffe03601600081602082378035828234f58015156039578182fd5b8082525050506014600cf3";
export const HOOK_FLAGS = 0xc0n;
export const FLAG_MASK = 0x3fffn;
export const SQRT_PRICE_1_1 = 79228162514264337593543950336n;
export const MIN_SQRT = 4295128739n + 1n;
export const MAX_SQRT = 1461446703485210103287273052203988822378723970342n - 1n;
export const E18 = 10n ** 18n;
export const DAY = 86400;

const selector = (sig: string) => toFunctionSelector(sig).slice(2);

export async function expectRevert(p: Promise<unknown>, sig: string) {
  await assert.rejects(p, (e: Error) => {
    const text = `${e.message} ${(e as any).details ?? ""} ${JSON.stringify((e as any).cause ?? "", (_, v) => (typeof v === "bigint" ? v.toString() : v))}`;
    assert.ok(text.toLowerCase().includes(selector(sig)), `expected ${sig} (${selector(sig)}), got: ${e.message.slice(0, 400)}`);
    return true;
  });
}

/** Reverts with no return data at all (e.g. a failed abi.decode of malformed hookData when called directly). */
export async function expectEmptyRevert(p: Promise<unknown>) {
  await assert.rejects(p, (e: any) => {
    const data = e.walk?.((x: any) => typeof x?.data === "string")?.data;
    assert.ok(data === undefined || data === "0x", `expected empty revert data, got: ${String(data).slice(0, 80)}`);
    return true;
  });
}

export async function anyRevert(p: Promise<unknown>) {
  await assert.rejects(p);
}

export async function deployAll(viem: any, testClient: any, owner: any, wideLiquidity = false) {
  await testClient.setCode({ address: CREATE2_DEPLOYER, bytecode: CREATE2_RUNTIME });
  const manager = await viem.deployContract("PoolManager", [owner.account.address]);
  const swapRouter = await viem.deployContract("PoolSwapTest", [manager.address]);
  const otherRouter = await viem.deployContract("PoolSwapTest", [manager.address]);
  const liqRouter = await viem.deployContract("PoolModifyLiquidityTest", [manager.address]);

  const artifact = await (await import("hardhat")).artifacts.readArtifact("AgentGuardHook");
  const args = encodeAbiParameters(
    [{ type: "address" }, { type: "address" }, { type: "int24" }, { type: "uint64" }],
    [manager.address, owner.account.address, 200, 300n],
  );
  const initCode = concat([artifact.bytecode as Hex, args]);
  const initHash = keccak256(initCode);
  let salt: Hex = zeroHash;
  let hookAddr: Address = zeroAddress;
  for (let i = 0n; ; i++) {
    salt = `0x${i.toString(16).padStart(64, "0")}`;
    hookAddr = getContractAddress({ opcode: "CREATE2", from: CREATE2_DEPLOYER, salt, bytecodeHash: initHash });
    if ((BigInt(hookAddr) & FLAG_MASK) === HOOK_FLAGS) break;
  }
  await owner.sendTransaction({ to: CREATE2_DEPLOYER, data: concat([salt, initCode]) });
  const hook = await viem.getContractAt("AgentGuardHook", hookAddr);

  const tA = await viem.deployContract("MockToken", ["A", "A"]);
  const tB = await viem.deployContract("MockToken", ["B", "B"]);
  const [t0, t1] = BigInt(tA.address) < BigInt(tB.address) ? [tA, tB] : [tB, tA];
  const key = { currency0: t0.address, currency1: t1.address, fee: 3000, tickSpacing: 60, hooks: hookAddr };
  await manager.write.initialize([key, SQRT_PRICE_1_1]);
  const poolId = keccak256(
    encodeAbiParameters(
      [{ type: "address" }, { type: "address" }, { type: "uint24" }, { type: "int24" }, { type: "address" }],
      [key.currency0, key.currency1, key.fee, key.tickSpacing, key.hooks],
    ),
  );
  return { manager, swapRouter, otherRouter, liqRouter, hook, t0, t1, key, poolId, wideLiquidity };
}

export async function fund(viem: any, d: any, who: any, withApprove: Address[]) {
  for (const t of [d.t0, d.t1]) {
    await t.write.mint([who.account.address, 1000n * E18]);
    for (const r of withApprove) {
      const asWho = await viem.getContractAt("MockToken", t.address, { client: { wallet: who } });
      await asWho.write.approve([r, 2n ** 255n]);
    }
  }
}

/** current tick read straight from PoolManager storage (POOLS_SLOT = 6). */
export async function currentTick(manager: any, poolId: Hex): Promise<number> {
  const slot = keccak256(encodeAbiParameters([{ type: "bytes32" }, { type: "uint256" }], [poolId, 6n]));
  const v = BigInt(await manager.read.extsload([slot]));
  let tick = Number((v >> 160n) & 0xffffffn);
  if (tick >= 1 << 23) tick -= 1 << 24;
  return tick;
}

export function poolIdOf(key: { currency0: Address; currency1: Address; fee: number; tickSpacing: number; hooks: Address }): Hex {
  return keccak256(
    encodeAbiParameters(
      [{ type: "address" }, { type: "address" }, { type: "uint24" }, { type: "int24" }, { type: "address" }],
      [key.currency0, key.currency1, key.fee, key.tickSpacing, key.hooks],
    ),
  );
}

const SWAP_AUTH_TYPES = {
  SwapAuth: [
    { name: "agent", type: "address" },
    { name: "router", type: "address" },
    { name: "poolId", type: "bytes32" },
    { name: "zeroForOne", type: "bool" },
    { name: "amountSpecified", type: "int256" },
    { name: "sqrtPriceLimitX96", type: "uint160" },
    { name: "nonce", type: "uint256" },
    { name: "deadline", type: "uint256" },
  ],
} as const;

export const MAX_SIGNATURE_VALIDITY = 300n;
let nonceCounter = 1n;

/** Builds hookData = abi.encode(agent, deadline, nonce, signature); `signer` signs the EIP-712 SwapAuth for `agent` (default: signer). */
export async function signHookData(
  signer: any,
  hook: { address: Address },
  p: {
    router: Address;
    poolId: Hex;
    zeroForOne: boolean;
    amountSpecified: bigint;
    sqrtPriceLimitX96?: bigint; // default: the no-limit bound for the direction
    agent?: Address;
    nonce?: bigint;
    deadline?: bigint; // default: latest block time + MAX_SIGNATURE_VALIDITY
    chainId?: number; // default: the signer's chain
    verifyingContract?: Address; // default: the hook
  },
): Promise<Hex> {
  const agent = p.agent ?? (signer.account.address as Address);
  const nonce = p.nonce ?? nonceCounter++;
  const deadline = p.deadline ?? BigInt((await signer.request({ method: "eth_getBlockByNumber", params: ["latest", false] })).timestamp) + MAX_SIGNATURE_VALIDITY;
  const sqrtPriceLimitX96 = p.sqrtPriceLimitX96 ?? (p.zeroForOne ? MIN_SQRT : MAX_SQRT);
  const signature = await signer.signTypedData({
    account: signer.account,
    domain: {
      name: "AgentGuardHook",
      version: "1",
      chainId: p.chainId ?? (await signer.getChainId()),
      verifyingContract: p.verifyingContract ?? hook.address,
    },
    types: SWAP_AUTH_TYPES,
    primaryType: "SwapAuth",
    message: {
      agent,
      router: p.router,
      poolId: p.poolId,
      zeroForOne: p.zeroForOne,
      amountSpecified: p.amountSpecified,
      sqrtPriceLimitX96,
      nonce,
      deadline,
    },
  });
  return encodeAbiParameters(
    [{ type: "address" }, { type: "uint256" }, { type: "uint256" }, { type: "bytes" }],
    [agent, deadline, nonce, signature],
  );
}
