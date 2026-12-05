import {
  encodeFunctionData, parseAbi, zeroAddress, zeroHash,
} from "viem";
import type { Account, Address, Hex, PublicClient, WalletClient } from "viem";
import { namehash, packetToBytes } from "viem/ens";
import { keccak256, toHex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import type { IEnsAdapter } from "../../../../packages/shared/src/adapters/IEnsAdapter.ts";
import type { ResolvedEnsAgentProfile } from "../../../../packages/shared/src/types.ts";

// ABI facts verified against ensdomains/contracts-v2 (main) source, see ENS_NOTES.md.
export const registrarAbi = parseAbi([
  "function isAvailable(string label) view returns (bool)",
  "function getRegisterPrice(string label, uint64 duration, address paymentToken) view returns (uint256 base, uint256 premium)",
  "function makeCommitment(string label, address owner, bytes32 secret, address subregistry, address resolver, uint64 duration, bytes32 referrer) pure returns (bytes32)",
  "function commit(bytes32 commitment)",
  "function register(string label, address owner, bytes32 secret, address subregistry, address resolver, uint64 duration, address paymentToken, bytes32 referrer) returns (uint256)",
]);
export const registryAbi = parseAbi([
  "function register(string label, address owner, address registry, address resolver, uint256 roleBitmap, uint64 expiry) returns (uint256)",
  "function unregister(uint256 anyId)",
  "function grantRoles(uint256 anyId, uint256 roleBitmap, address account) returns (bool)",
  "function revokeRoles(uint256 anyId, uint256 roleBitmap, address account) returns (bool)",
]);
export const universalResolverAbi = parseAbi([
  "function findExactRegistry(bytes name) view returns (address)",
]);
export const resolverAbi = parseAbi([
  "function setText(bytes32 node, string key, string value)",
  "function multicall(bytes[] data) returns (bytes[] results)",
  // PublicResolverV2 authorization (delegate approval)
  "function approve(bytes32 node, address delegate, bool approved)",
  // PermissionedResolver authorization (per-key ROLE_SET_TEXT)
  "function authorizeTextRoles(bytes toName, string key, address account, bool grant) returns (bool)",
]);

// RegistryRolesLib / bit positions (verified in source)
export const ROLE_REGISTRAR = 1n << 0n;
export const ROLE_UNREGISTER = 1n << 12n;
export const ROLE_SET_RESOLVER = 1n << 24n;
export const MAX_UINT64 = (1n << 64n) - 1n;

export const ENSIP26_KEYS = ["agent-context", "agent-endpoint[mcp]", "agent-endpoint[a2a]"] as const;

/** ENSIP-25 key: agent-registration[<erc7930_registry>][<agentId>] = "1" */
export function ensip25Key(erc7930Registry: string, agentId: string): string {
  return `agent-registration[${erc7930Registry}][${agentId}]`;
}

export interface EnsV2AdapterOptions {
  publicClient: PublicClient;
  /** Desk signer used for mint/grant/prune. Required only when broadcasting. */
  walletClient?: WalletClient;
  /** Address used as msg.sender for simulation when no walletClient is given. */
  account?: Address;
  /** Builds a wallet client for an arbitrary signer (setAgentRecords). Required only when broadcasting. */
  walletClientFor?: (account: Account) => WalletClient;
  addresses: { universalResolver: Address; entryPoint: Address; resolver: Address };
  /** "public" = PublicResolverV2 (approve), "permissioned" = PermissionedResolver (authorizeTextRoles). */
  resolverKind: "public" | "permissioned";
  /** Default true: only simulate and return calldata. */
  dryRun?: boolean;
  /** Must be true for any broadcast. */
  sendTransactions?: boolean;
  /** Subname expiry (unix seconds). Default max uint64. */
  subnameExpiry?: bigint;
  /** ERC-7930 registry address string for ENSIP-25 keys (optional). */
  agentRegistryErc7930?: string;
}

export interface WriteResult {
  txHash: Hex;
  dryRun: boolean;
  to: Address;
  data: Hex;
}

function splitName(ensName: string): { label: string; parent: string } {
  const i = ensName.indexOf(".");
  if (i <= 0) throw new Error(`not a subname: ${ensName}`);
  return { label: ensName.slice(0, i), parent: ensName.slice(i + 1) };
}

export class EnsV2Adapter implements IEnsAdapter {
  private readonly o: EnsV2AdapterOptions;

  constructor(options: EnsV2AdapterOptions) {
    this.o = options;
  }

  private get dryRun(): boolean {
    return this.o.dryRun ?? true;
  }

  private signerAddress(): Address {
    const a = this.o.walletClient?.account?.address ?? this.o.account;
    if (!a) throw new Error("no signer address: provide walletClient.account or account");
    return a;
  }

  private async write(params: {
    to: Address; abi: any; functionName: string; args: readonly unknown[];
    account: Account | Address; wallet?: WalletClient;
  }): Promise<WriteResult> {
    if (!this.dryRun && this.o.sendTransactions !== true) {
      throw new Error("refusing to broadcast: sendTransactions flag is not true");
    }
    const sim = await this.o.publicClient.simulateContract({
      address: params.to, abi: params.abi, functionName: params.functionName, args: params.args as any,
      account: params.account,
    } as any);
    const data = encodeFunctionData({ abi: params.abi, functionName: params.functionName, args: params.args } as any);
    if (this.dryRun) return { txHash: zeroHash, dryRun: true, to: params.to, data };
    const wallet = params.wallet ?? this.o.walletClient;
    if (!wallet) throw new Error("walletClient required to broadcast");
    const txHash = await wallet.writeContract((sim as any).request);
    return { txHash, dryRun: false, to: params.to, data };
  }

  private async subregistryOf(parent: string): Promise<Address> {
    const reg = await this.o.publicClient.readContract({
      address: this.o.addresses.universalResolver, abi: universalResolverAbi,
      functionName: "findExactRegistry", args: [toHex(packetToBytes(parent))],
    });
    if (reg === zeroAddress) throw new Error(`no subregistry set for ${parent}; set one first (see ENS_NOTES.md)`);
    return reg;
  }

  /** Owner of the new subname is the desk signer; the agent gets record edit rights via grantRecordEditRole. */
  async mintSubname(parent: string, label: string, _agentEvm: `0x${string}`): Promise<WriteResult & { ensName: string }> {
    const registry = await this.subregistryOf(parent);
    const r = await this.write({
      to: registry, abi: registryAbi, functionName: "register",
      args: [label, this.signerAddress(), zeroAddress, this.o.addresses.resolver,
        ROLE_SET_RESOLVER | ROLE_UNREGISTER, this.o.subnameExpiry ?? MAX_UINT64],
      account: this.signerAddress(),
    });
    return { ...r, ensName: `${label}.${parent}` };
  }

  private editableKeys(ensName: string): string[] {
    const keys: string[] = [...ENSIP26_KEYS];
    if (this.o.agentRegistryErc7930) keys.push(ensip25Key(this.o.agentRegistryErc7930, splitName(ensName).label));
    return keys;
  }

  async grantRecordEditRole(ensName: string, agentEvm: `0x${string}`): Promise<WriteResult> {
    const resolver = this.o.addresses.resolver;
    if (this.o.resolverKind === "public") {
      return this.write({
        to: resolver, abi: resolverAbi, functionName: "approve",
        args: [namehash(ensName), agentEvm, true], account: this.signerAddress(),
      });
    }
    const dnsName = toHex(packetToBytes(ensName));
    const calls = this.editableKeys(ensName).map((key) =>
      encodeFunctionData({ abi: resolverAbi, functionName: "authorizeTextRoles", args: [dnsName, key, agentEvm, true] }));
    return this.write({
      to: resolver, abi: resolverAbi, functionName: "multicall", args: [calls], account: this.signerAddress(),
    });
  }

  /** Sets text records (empty string clears) from `signerKey`, which must own the name or hold edit rights. */
  async setAgentRecords(ensName: string, records: Record<string, string>, signerKey: `0x${string}`): Promise<WriteResult> {
    const account = privateKeyToAccount(signerKey);
    const node = namehash(ensName);
    const calls = Object.entries(records).map(([k, v]) =>
      encodeFunctionData({ abi: resolverAbi, functionName: "setText", args: [node, k, v] }));
    if (calls.length === 0) throw new Error("no records to set");
    const wallet = this.dryRun ? undefined : this.o.walletClientFor?.(account);
    if (!this.dryRun && !wallet) throw new Error("walletClientFor required to broadcast setAgentRecords");
    return this.write({
      to: this.o.addresses.resolver, abi: resolverAbi, functionName: "multicall", args: [calls], account, wallet,
    });
  }

  async resolveAgentProfile(ensName: string): Promise<ResolvedEnsAgentProfile> {
    const universalResolverAddress = this.o.addresses.entryPoint;
    const text = (key: string): Promise<string | null> =>
      this.o.publicClient.getEnsText({ name: ensName, key, universalResolverAddress });
    const regKey = this.o.agentRegistryErc7930
      ? ensip25Key(this.o.agentRegistryErc7930, splitName(ensName).label) : null;
    const [evmAddress, agentRegistration, agentContext, mcpEndpoint, a2aEndpoint] = await Promise.all([
      this.o.publicClient.getEnsAddress({ name: ensName, universalResolverAddress }),
      regKey ? text(regKey) : Promise.resolve(null),
      text("agent-context"), text("agent-endpoint[mcp]"), text("agent-endpoint[a2a]"),
    ]);
    return { ensName, evmAddress, agentRegistration, agentContext, mcpEndpoint, a2aEndpoint };
  }

  /** Unregisters the label (needs ROLE_UNREGISTER on the token or registry root). Does not clear resolver text. */
  async pruneSubname(ensName: string): Promise<WriteResult> {
    const { label, parent } = splitName(ensName);
    const registry = await this.subregistryOf(parent);
    return this.write({
      to: registry, abi: registryAbi, functionName: "unregister",
      args: [BigInt(keccak256(toHex(label)))], account: this.signerAddress(),
    });
  }
}
