import { test } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { createApp } from "../src/app.ts";
import { HederaAdapter } from "../src/adapters/HederaAdapter.ts";
import { UpstreamError } from "../src/guard.ts";
import { agent, BUILDER, fakeEngine, FakeEnsAdapter, FakeHederaAdapter, FakeHookAdapter, freshDb, TOPIC } from "./helpers.ts";
import { EvolutionController } from "../src/runner/EvolutionController.ts";

function serve(hedera: any, db = freshDb([agent("scout-01"), agent("guard-01")]), live = true) {
  const evolution = new EvolutionController({ db, hedera, hook: new FakeHookAdapter(), ens: new FakeEnsAdapter(), topicId: TOPIC, treasuryId: "0.0.8000",
    parentEns: "darwindesk.eth", builderWallets: [BUILDER], ensOwnerKey: `0x${"11".repeat(32)}`, spawnInitialTinybars: 1n });
  const app = createApp({
    fleet: { db, hedera, hook: new FakeHookAdapter(), ens: new FakeEnsAdapter(), engine: fakeEngine(), evolution, topicId: TOPIC, network: "testnet",
      parentEns: "darwindesk.eth", builderWallets: [BUILDER], adminKey: "k".repeat(32), live, demoReadonly: false, evmExplorer: "https://sepolia.etherscan.io", evmNetwork: "sepolia", syncTtlMs: 1e9 },
    x402: { db, hedera, engine: fakeEngine(), topicId: TOPIC, network: "testnet", asset: "HBAR", builderWallets: [BUILDER], live },
  });
  const server = app.listen(0);
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { db, base, close: () => server.close() };
}
const pay = (base: string, header = "paid-1") => fetch(`${base}/api/x402/risk-quote/scout-01?pair=HBAR-USDC`, { headers: { "PAYMENT-SIGNATURE": header } });

test("402 body and header use the verified wire format; amount is integer HBAR math", async () => {
  // FakeFacilitatorFetch: answers GET /supported like the verified Blocky402 testnet payload.
  const FakeFacilitatorFetch = (async (url: string) => {
    assert.ok(String(url).endsWith("/supported"));
    return new Response(JSON.stringify({ kinds: [{ x402Version: 2, scheme: "exact", network: "hedera:testnet", extra: { feePayer: "0.0.7162784" } }] }), { status: 200 });
  }) as unknown as typeof fetch;
  const hedera = new HederaAdapter({ network: "testnet", mirrorUrl: "http://m/api/v1", facilitatorUrl: "http://f", asset: "HBAR",
    hbarPriceMicroUsd: async () => 50_000n, fetchImpl: FakeFacilitatorFetch });
  const s = serve(hedera);
  try {
    const res = await fetch(`${s.base}/api/x402/risk-quote/scout-01`);
    assert.equal(res.status, 402);
    const body: any = await res.json();
    const hdr = JSON.parse(Buffer.from(res.headers.get("PAYMENT-REQUIRED")!, "base64").toString());
    assert.deepEqual(hdr, body);
    assert.equal(body.x402Version, 2);
    const a = body.accepts[0];
    assert.equal(a.scheme, "exact");
    assert.equal(a.network, "hedera:testnet");
    assert.equal(a.asset, "0.0.0"); // native HBAR default
    assert.equal(a.payTo, agent("scout-01").hederaAccountId);
    assert.equal(a.amount, "40000000"); // 20_000 micro-USD at $0.05/HBAR = 0.4 HBAR = 40_000_000 tinybars
    assert.equal(a.extra.feePayer, "0.0.7162784");
  } finally { s.close(); }
});

test("paid path settles once, publishes REVENUE+DECISION, and dedupes a replayed header", async () => {
  const hedera = new FakeHederaAdapter();
  const s = serve(hedera);
  try {
    const first = await pay(s.base);
    assert.equal(first.status, 200);
    const j: any = await first.json();
    assert.equal(j.agentId, "scout-01");
    assert.equal(j.hcsSeq, 1);
    assert.ok(["LOW", "MEDIUM", "HIGH"].includes(j.liquidationRisk));
    assert.deepEqual(hedera.published.map((e) => e.kind), ["REVENUE_X402", "DECISION"]);
    assert.equal(hedera.published[0].amountMicroUsd, "20000");
    const replay = await pay(s.base);
    assert.equal(replay.status, 409);
    assert.equal(hedera.settleCalls, 1);
    assert.equal(hedera.published.length, 2);
  } finally { s.close(); }
});

test("same settled txRef under a different header is not credited twice", async () => {
  const hedera = new FakeHederaAdapter();
  hedera.fixedTxId = "0.0.4242@1700000000.000000001";
  const s = serve(hedera);
  try {
    assert.equal((await pay(s.base, "h1")).status, 200);
    assert.equal((await pay(s.base, "h2")).status, 409);
    assert.equal(hedera.published.filter((e) => e.kind === "REVENUE_X402").length, 1);
  } finally { s.close(); }
});

test("I1: builder and fleet payers are rejected before settlement", async () => {
  for (const payer of [BUILDER, agent("guard-01").hederaAccountId]) {
    const hedera = new FakeHederaAdapter();
    hedera.payer = payer;
    const s = serve(hedera);
    try {
      const res = await pay(s.base);
      assert.equal(res.status, 403);
      assert.equal(hedera.settleCalls, 0);
      assert.equal(hedera.published.length, 0);
    } finally { s.close(); }
  }
});

test("facilitator timeout -> 503, no HCS write, header released for retry", async () => {
  const hedera = new FakeHederaAdapter();
  hedera.settleError = new UpstreamError("facilitator /settle failed after retry: timeout");
  const s = serve(hedera);
  try {
    const res = await pay(s.base);
    assert.equal(res.status, 503);
    assert.equal(hedera.published.length, 0);
    assert.equal(s.db.allEvents().length, 0);
    hedera.settleError = null;
    assert.equal((await pay(s.base)).status, 200); // same header may be retried
  } finally { s.close(); }
});

test("real adapter: timeout is retried exactly once with backoff, then UpstreamError", async () => {
  let calls = 0;
  const FakeHangingFetch = ((_u: string, init: any) => { calls++; return new Promise((_r, rej) => init.signal.addEventListener("abort", () => rej(new Error("aborted")))); }) as unknown as typeof fetch;
  const hedera = new HederaAdapter({ network: "testnet", mirrorUrl: "http://m/api/v1", facilitatorUrl: "http://f", asset: "USDC", fetchImpl: FakeHangingFetch,
    timeoutMs: 20, backoffMs: 5, env: { LIVE_MODE: "yes" } });
  const t0 = Date.now();
  await assert.rejects(() => hedera.verifyX402(Buffer.from(JSON.stringify({ x402Version: 2, payload: { transaction: "x" }, accepted: {} })).toString("base64"), 20_000n, "0.0.1", { live: true }), UpstreamError);
  assert.equal(calls, 2);
  assert.ok(Date.now() - t0 >= 25);
});

test("live guard: writes refused without LIVE_MODE or per-call flag", async () => {
  const mk = (env: Record<string, string>) => new HederaAdapter({ network: "testnet", mirrorUrl: "http://m/api/v1", asset: "HBAR", env });
  await assert.rejects(() => mk({}).publishHcsEvent("0.0.1", {} as any, { live: true }), /LIVE_MODE/);
  await assert.rejects(() => mk({ LIVE_MODE: "yes" }).publishHcsEvent("0.0.1", {} as any), /per-call/);
  await assert.rejects(() => mk({ LIVE_MODE: "yes" }).sweepBalance("0.0.1", "0.0.2"), /per-call/);
});

test("mirror fetch: ordering, chunk reassembly, non-event messages skipped", async () => {
  const e = (txRef: string) => JSON.stringify({ v: 1, ts: 1, epoch: 1, agentId: "a", kind: "DECISION", amountMicroUsd: "0", counterparty: "self", txRef, reasonHash: `0x${"cd".repeat(32)}` });
  const b64 = (s: string) => Buffer.from(s).toString("base64");
  const big = e("chunked");
  const pages: any[] = [
    { messages: [{ sequence_number: 3, consensus_timestamp: "3", message: b64(e("third")) }, { sequence_number: 1, consensus_timestamp: "1", message: b64("not json") }], links: { next: "/api/v1/topics/0.0.1/messages?page=2" } },
    { messages: [
      { sequence_number: 4, consensus_timestamp: "4", message: b64(big.slice(0, 40)), chunk_info: { initial_transaction_id: { a: 1 }, number: 1, total: 2 } },
      { sequence_number: 5, consensus_timestamp: "5", message: b64(big.slice(40)), chunk_info: { initial_transaction_id: { a: 1 }, number: 2, total: 2 } },
      { sequence_number: 2, consensus_timestamp: "2", message: b64(e("second")) }], links: {} },
  ];
  let i = 0;
  const FakeMirrorFetch = (async () => new Response(JSON.stringify(pages[i++]), { status: 200 })) as unknown as typeof fetch;
  const hedera = new HederaAdapter({ network: "testnet", mirrorUrl: "http://mirror.test/api/v1", asset: "HBAR", fetchImpl: FakeMirrorFetch });
  const msgs = await hedera.fetchHcsMessages("0.0.1");
  assert.deepEqual(msgs.map((m) => [m.seq, m.event.txRef]), [[2, "second"], [3, "third"], [5, "chunked"]]);
});
