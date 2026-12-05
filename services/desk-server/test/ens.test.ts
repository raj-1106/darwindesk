import { test } from "node:test";
import assert from "node:assert/strict";
import { decodeFunctionData, keccak256, toHex, zeroAddress, zeroHash } from "viem";
import { generatePrivateKey } from "viem/accounts";
import { namehash } from "viem/ens";
import {
  EnsV2Adapter, ensip25Key, registryAbi, resolverAbi, ROLE_SET_RESOLVER, ROLE_UNREGISTER, MAX_UINT64,
} from "../src/adapters/EnsV2Adapter.ts";

const SUBREG = "0x00000000000000000000000000000000000000a1" as const;
const RESOLVER = "0x00000000000000000000000000000000000000b2" as const;
const UR = "0x00000000000000000000000000000000000000c3" as const;
const ENTRY = "0x00000000000000000000000000000000000000d4" as const;
const DESK = "0x00000000000000000000000000000000000000e5" as const;
const AGENT = "0x00000000000000000000000000000000000000f6" as const;
const REQ = { request: { marker: "sim-request" } };

function mocks(subregistry: string = SUBREG) {
  const calls = { simulate: [] as any[], write: [] as any[] };
  const publicClient: any = {
    readContract: async () => subregistry,
    simulateContract: async (a: any) => { calls.simulate.push(a); return REQ; },
    getEnsText: async ({ key }: any) => (key === "agent-endpoint[mcp]" ? "https://mcp.example" : null),
    getEnsAddress: async () => AGENT,
  };
  const walletClient: any = {
    account: { address: DESK },
    writeContract: async (req: any) => { calls.write.push(req); return "0x" + "11".repeat(32); },
  };
  return { calls, publicClient, walletClient };
}

function adapter(over: Record<string, unknown> = {}, kind: "public" | "permissioned" = "permissioned") {
  const m = mocks();
  const a = new EnsV2Adapter({
    publicClient: m.publicClient, walletClient: m.walletClient,
    addresses: { universalResolver: UR, entryPoint: ENTRY, resolver: RESOLVER },
    resolverKind: kind, ...over,
  });
  return { a, ...m };
}

test("ensip25Key format", () => {
  assert.equal(ensip25Key("0xREG", "guard-01"), "agent-registration[0xREG][guard-01]");
});

test("mintSubname dryRun simulates, returns calldata, never broadcasts", async () => {
  const { a, calls } = adapter();
  const r = await a.mintSubname("darwindesk.eth", "guard-01", AGENT);
  assert.equal(r.dryRun, true);
  assert.equal(r.txHash, zeroHash);
  assert.equal(r.to, SUBREG);
  assert.equal(r.ensName, "guard-01.darwindesk.eth");
  assert.equal(calls.simulate.length, 1);
  assert.equal(calls.write.length, 0);
  const d = decodeFunctionData({ abi: registryAbi, data: r.data });
  assert.equal(d.functionName, "register");
  assert.deepEqual(d.args!.map((x) => (typeof x === "string" ? x.toLowerCase() : x)), ["guard-01", DESK, zeroAddress, RESOLVER, ROLE_SET_RESOLVER | ROLE_UNREGISTER, MAX_UINT64]);
});

test("refuses to broadcast unless sendTransactions is true", async () => {
  const { a, calls } = adapter({ dryRun: false });
  await assert.rejects(a.mintSubname("darwindesk.eth", "guard-01", AGENT), /sendTransactions/);
  assert.equal(calls.simulate.length, 0);
  assert.equal(calls.write.length, 0);
});

test("broadcasts the simulated request when dryRun=false and sendTransactions=true", async () => {
  const { a, calls } = adapter({ dryRun: false, sendTransactions: true });
  const r = await a.pruneSubname("guard-01.darwindesk.eth");
  assert.equal(r.dryRun, false);
  assert.deepEqual(calls.write, [REQ.request]);
  const d = decodeFunctionData({ abi: registryAbi, data: r.data });
  assert.equal(d.functionName, "unregister");
  assert.deepEqual(d.args, [BigInt(keccak256(toHex("guard-01")))]);
});

test("mint fails clearly when parent has no subregistry", async () => {
  const m = mocks(zeroAddress);
  const a = new EnsV2Adapter({
    publicClient: m.publicClient, account: DESK,
    addresses: { universalResolver: UR, entryPoint: ENTRY, resolver: RESOLVER }, resolverKind: "permissioned",
  });
  await assert.rejects(a.mintSubname("darwindesk.eth", "x", AGENT), /no subregistry/);
});

test("grantRecordEditRole: public resolver uses approve(node, agent, true)", async () => {
  const { a } = adapter({}, "public");
  const r = await a.grantRecordEditRole("guard-01.darwindesk.eth", AGENT);
  const d = decodeFunctionData({ abi: resolverAbi, data: r.data });
  assert.equal(d.functionName, "approve");
  assert.deepEqual(d.args!.map((x) => (typeof x === "string" ? x.toLowerCase() : x)), [namehash("guard-01.darwindesk.eth"), AGENT, true]);
});

test("grantRecordEditRole: permissioned resolver multicalls authorizeTextRoles per ENSIP-25/26 key", async () => {
  const { a } = adapter({ agentRegistryErc7930: "0xREG" });
  const r = await a.grantRecordEditRole("guard-01.darwindesk.eth", AGENT);
  const outer = decodeFunctionData({ abi: resolverAbi, data: r.data });
  assert.equal(outer.functionName, "multicall");
  const keys = (outer.args![0] as `0x${string}`[]).map((c) => {
    const inner = decodeFunctionData({ abi: resolverAbi, data: c });
    assert.equal(inner.functionName, "authorizeTextRoles");
    assert.equal((inner.args![2] as string).toLowerCase(), AGENT);
    assert.equal(inner.args![3], true);
    return inner.args![1];
  });
  assert.deepEqual(keys, ["agent-context", "agent-endpoint[mcp]", "agent-endpoint[a2a]", "agent-registration[0xREG][guard-01]"]);
});

test("setAgentRecords dryRun encodes setText multicall without needing a wallet", async () => {
  const { a, calls } = adapter({ walletClient: undefined, account: DESK });
  const r = await a.setAgentRecords("guard-01.darwindesk.eth", { "agent-endpoint[mcp]": "https://mcp.example", "agent-context": "" }, generatePrivateKey());
  const outer = decodeFunctionData({ abi: resolverAbi, data: r.data });
  const inner = (outer.args![0] as `0x${string}`[]).map((c) => decodeFunctionData({ abi: resolverAbi, data: c }));
  assert.deepEqual(inner.map((i) => i.args), [
    [namehash("guard-01.darwindesk.eth"), "agent-endpoint[mcp]", "https://mcp.example"],
    [namehash("guard-01.darwindesk.eth"), "agent-context", ""],
  ]);
  assert.equal(calls.write.length, 0);
});

test("resolveAgentProfile reads via the entry point", async () => {
  const { a } = adapter();
  const p = await a.resolveAgentProfile("guard-01.darwindesk.eth");
  assert.equal(p.mcpEndpoint, "https://mcp.example");
  assert.equal(p.a2aEndpoint, null);
  assert.equal(p.evmAddress, AGENT);
});
