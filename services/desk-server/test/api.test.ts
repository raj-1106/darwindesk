import { test } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { decodeAbiParameters, recoverTypedDataAddress } from "viem";
import { createApp } from "../src/app.ts";
import { adminKeyMatches } from "../src/routes/fleetApi.ts";
import { EvolutionController } from "../src/runner/EvolutionController.ts";
import { evaluate } from "../src/runner/RiskDecisionEngine.ts";
import { replay } from "../src/runner/replay.ts";
import { loadDeskConfig } from "../src/config.ts";
import { SWAP_AUTH_TYPES, UniswapHookAdapter } from "../src/adapters/UniswapHookAdapter.ts";
import { sortEvents } from "../src/hcs.ts";
import { agent, BUILDER, ev, fakeEngine, FakeEnsAdapter, FakeHederaAdapter, FakeHookAdapter, freshDb, TOPIC } from "./helpers.ts";

const ADMIN = "k".repeat(32);
function serve(o: { demoReadonly?: boolean; rate?: number } = {}) {
  const db = freshDb([agent("scout-01")]);
  const hedera = new FakeHederaAdapter();
  const hook = new FakeHookAdapter();
  const ens = new FakeEnsAdapter();
  const evolution = new EvolutionController({ db, hedera, hook, ens, topicId: TOPIC, treasuryId: "0.0.8000", parentEns: "darwindesk.eth",
    builderWallets: [BUILDER], ensOwnerKey: `0x${"11".repeat(32)}`, spawnInitialTinybars: 1n });
  const app = createApp({ rateLimitPerMin: o.rate,
    fleet: { db, hedera, hook, ens, engine: fakeEngine(), evolution, topicId: TOPIC, network: "testnet", parentEns: "darwindesk.eth", builderWallets: [BUILDER],
      adminKey: ADMIN, live: false, demoReadonly: o.demoReadonly ?? false, evmExplorer: "https://sepolia.etherscan.io", evmNetwork: "sepolia", syncTtlMs: 1e9 },
    x402: { db, hedera, engine: fakeEngine(), topicId: TOPIC, network: "testnet", asset: "HBAR", builderWallets: [BUILDER], live: false } });
  const server = app.listen(0);
  return { base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, close: () => server.close() };
}
const post = (base: string, path: string, key?: string) =>
  fetch(base + path, { method: "POST", headers: { "content-type": "application/json", ...(key ? { "X-ADMIN-KEY": key } : {}) }, body: "{}" });

test("admin routes: missing/wrong key 401, right key allowed (dry-run plan), constant-time helper", async () => {
  const s = serve();
  try {
    assert.equal((await post(s.base, "/api/evolution/run")).status, 401);
    assert.equal((await post(s.base, "/api/evolution/run", "wrong")).status, 401);
    assert.equal((await post(s.base, "/api/agents/scout-01/defi-tick", "x".repeat(32))).status, 401);
    const ok = await post(s.base, "/api/evolution/run", ADMIN);
    assert.equal(ok.status, 200);
    assert.equal(((await ok.json()) as any).dryRun, true);
    // live flag in body while LIVE_MODE is off -> 503, not an action
    const live = await fetch(`${s.base}/api/evolution/run`, { method: "POST", headers: { "content-type": "application/json", "X-ADMIN-KEY": ADMIN }, body: '{"live":true}' });
    assert.equal(live.status, 503);
  } finally { s.close(); }
  assert.equal(adminKeyMatches(ADMIN, ADMIN), true);
  assert.equal(adminKeyMatches("short", ADMIN), false);
  assert.equal(adminKeyMatches(undefined, ADMIN), false);
});

test("DEMO_READONLY: write routes return 503 even with the right key; reads still serve", async () => {
  const s = serve({ demoReadonly: true });
  try {
    assert.equal((await post(s.base, "/api/evolution/run", ADMIN)).status, 503);
    assert.equal((await post(s.base, "/api/agents/scout-01/defi-tick", ADMIN)).status, 503);
    assert.equal((await fetch(`${s.base}/api/health`)).status, 200);
    const fleet: any = await (await fetch(`${s.base}/api/fleet`)).json();
    assert.match(fleet.stateHash, /^0x[0-9a-f]{64}$/);
  } finally { s.close(); }
});

test("rate limit: 60/min/IP then 429", async () => {
  const s = serve();
  try {
    let last = 0;
    for (let i = 0; i < 61; i++) last = (await fetch(`${s.base}/api/health`)).status;
    assert.equal(last, 429);
  } finally { s.close(); }
});

test("replay determinism: shuffled input (with a conflicting duplicate txRef) gives an identical hash", () => {
  const events = [
    ev("a", "REVENUE_X402", 20_000n, "t1"), ev("a", "COST_INFERENCE", 5_000n, "t2"), ev("b", "REVENUE_X402", 30_000n, "t3"),
    ev("b", "COST_GAS", 1_000n, "t4"), ev("a", "REVENUE_X402", 99_999n, "t1"), // same txRef, different amount
  ];
  const base = replay(events).stateHash;
  const rng = (seed: number) => () => (seed = (seed * 1664525 + 1013904223) % 2 ** 32) / 2 ** 32;
  for (let seed = 1; seed <= 20; seed++) {
    const r = rng(seed);
    const shuffled = [...events].sort(() => r() - 0.5);
    assert.equal(replay(shuffled).stateHash, base);
  }
  assert.deepEqual(sortEvents(events).map((e) => e.txRef), sortEvents([...events].reverse()).map((e) => e.txRef));
});

test("risk engine is deterministic and hashes its payload", () => {
  const q = { pair: "HBAR-USDC", source: "t", priceMicroUsd: 50_000n, probeImpactBps: 400n, asOf: 5 };
  const a = evaluate(q);
  assert.deepEqual(a, evaluate(q));
  assert.equal(a.riskScore, 20);
  assert.equal(a.recommendedMaxSlippageBps, 500); // clamp(2*400+30, 30, 500)
  assert.equal(a.liquidationRisk, "LOW");
  assert.notEqual(a.reasonHash, evaluate({ ...q, probeImpactBps: 401n }).reasonHash);
});

test("startup config: refuses without live config, DEMO_READONLY relaxes only the secrets", () => {
  const base = {
    EVM_RPC_URL: "http://x", ENS_ETH_REGISTRAR: `0x${"1".repeat(40)}`, ENS_ROOT_REGISTRY: `0x${"1".repeat(40)}`, ENS_UNIVERSAL_RESOLVER: `0x${"1".repeat(40)}`,
    ENS_PUBLIC_RESOLVER: `0x${"1".repeat(40)}`, ENS_ENTRY_POINT: `0x${"1".repeat(40)}`, HEDERA_HCS_TOPIC_ID: "0.0.5", HEDERA_MIRROR_URL: "http://m", UNISWAP_V4_POOL_MANAGER: `0x${"1".repeat(40)}`,
  };
  assert.throws(() => loadDeskConfig(base), /refusing to start[\s\S]*ADMIN_API_KEY/);
  assert.equal(loadDeskConfig({ ...base, DEMO_READONLY: "yes" }).live, null);
  assert.throws(() => loadDeskConfig({ DEMO_READONLY: "yes" }), /base config/);
});

test("uniswap adapter: hookData is signed by the AGENT key (EIP-712 SwapAuth) and the swap is sent by the agent", async () => {
  const owner = privateKeyToAccount(generatePrivateKey());
  const agentAcct = privateKeyToAccount(generatePrivateKey());
  const HOOK = `0x${"aa".repeat(20)}` as const;
  const ROUTER = `0x${"bb".repeat(20)}` as const;
  const key = { currency0: `0x${"c0".repeat(20)}` as const, currency1: `0x${"c1".repeat(20)}` as const, fee: 3000, tickSpacing: 60, hooks: HOOK };
  let sent: any;
  const FakePublicClient: any = {
    getChainId: async () => 11155111, getBlock: async () => ({ timestamp: 1_000n }),
    simulateContract: async (a: any) => ({ request: a }),
  };
  const FakeAgentWallet: any = { writeContract: async (req: any) => { sent = req; return `0x${"99".repeat(32)}`; } };
  FakePublicClient.waitForTransactionReceipt = async () => ({ status: "success" });
  const adapter = new UniswapHookAdapter({ publicClient: FakePublicClient, hook: HOOK, router: ROUTER, poolKey: key, env: { LIVE_MODE: "yes" },
    ownerWallet: { account: owner } as any, agentAccount: () => agentAcct, walletClientFor: () => FakeAgentWallet });

  await assert.rejects(() => adapter.executeGuardedSwap(agentAcct.address, true, -1n), /per-call/);
  await assert.rejects(() => adapter.executeGuardedSwap(agentAcct.address, true, 5n, { live: true }), /negative/);
  const out = await adapter.executeGuardedSwap(agentAcct.address, true, -1_000n, { live: true });
  assert.equal(out.allowed, true);
  assert.equal(sent.account.address, agentAcct.address);
  const hookData = sent.args[3];
  const [who, deadline, nonce, signature] = decodeAbiParameters([{ type: "address" }, { type: "uint256" }, { type: "uint256" }, { type: "bytes" }], hookData);
  assert.equal(who, agentAcct.address);
  assert.equal(deadline, 1_240n);
  const signer = await recoverTypedDataAddress({
    domain: { name: "AgentGuardHook", version: "1", chainId: 11155111, verifyingContract: HOOK }, types: SWAP_AUTH_TYPES, primaryType: "SwapAuth",
    message: { agent: who, router: ROUTER, poolId: adapter.poolId(), zeroForOne: true, amountSpecified: -1_000n, sqrtPriceLimitX96: 4295128740n, nonce, deadline }, signature,
  });
  assert.equal(signer, agentAcct.address);
  assert.notEqual(signer, owner.address);
  // a simulated revert is reported as blocked, with no tx hash invented
  FakePublicClient.simulateContract = async () => { throw Object.assign(new Error("x"), { shortMessage: "AgentCapExceeded" }); };
  const blocked = await adapter.executeGuardedSwap(agentAcct.address, true, -9n, { live: true });
  assert.equal(blocked.allowed, false);
  assert.match(blocked.revertReason!, /AgentCapExceeded/);
  assert.equal(blocked.txHash, `0x${"0".repeat(64)}`);
});
