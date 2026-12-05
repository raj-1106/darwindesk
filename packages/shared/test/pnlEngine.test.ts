import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  computeEpochPnl, computeFleetSnapshot, dedupeByTxRef, marginBps, nextPrice, serializeHcsEvent,
} from "../src/pnlEngine.ts";
import { BUILDER_WALLETS, GOLDEN_VECTORS, ev } from "../src/goldenVectors.ts";

for (const v of GOLDEN_VECTORS) {
  test(`golden vector ${v.name}`, () => {
    const run = () =>
      computeFleetSnapshot({
        events: v.events, agents: v.agents, epoch: v.epoch, builderWallets: BUILDER_WALLETS, billingCycles: v.billingCycles,
      });
    const r = run();
    for (const a of r.snapshot.agents) {
      const exp = v.expected.agents[a.agentId]!;
      assert.equal(a.grossRevenueMicroUsd, exp.gross, `${a.agentId} gross`);
      assert.equal(a.totalCostMicroUsd, exp.cost, `${a.agentId} cost`);
      assert.equal(a.netPnlMicroUsd, exp.net, `${a.agentId} net`);
      assert.equal(a.marginBps, exp.marginBps, `${a.agentId} margin`);
      assert.equal(a.nextPriceMicroUsd, exp.nextPrice, `${a.agentId} nextPrice`);
      assert.equal(a.prune, exp.prune, `${a.agentId} prune`);
    }
    if (v.expected.spawn === null) assert.equal(r.snapshot.spawn, null);
    else {
      assert.equal(r.snapshot.spawn?.parentAgentId, v.expected.spawn.parentAgentId);
      assert.equal(r.snapshot.spawn?.generation, v.expected.spawn.generation);
      assert.equal(r.snapshot.spawn?.x402QuotePriceMicroUsd, v.expected.spawn.price);
      assert.equal(r.snapshot.spawn?.maxSwapMicroUsd, v.expected.spawn.maxSwap);
    }
    assert.equal(r.stateHash, v.expected.stateHash);
    // I5: independent sha256 of the canonical string, and byte-identical across runs.
    assert.equal(r.stateHash, "0x" + createHash("sha256").update(r.canonicalJson).digest("hex"));
    assert.equal(run().canonicalJson, r.canonicalJson);
  });
}

test("I5: event order of non-duplicate events does not change the hash", () => {
  const v = GOLDEN_VECTORS[0]!;
  const rev = computeFleetSnapshot({
    events: [...v.events].reverse(), agents: [...v.agents].reverse(), epoch: v.epoch, builderWallets: BUILDER_WALLETS,
  });
  assert.equal(rev.stateHash, v.expected.stateHash);
});

test("I1: builder wallet, fleet account and self revenue are excluded", () => {
  const ctx = { builderWallets: ["0.0.1111"], fleetAccounts: ["0.0.2002"] };
  const events = [
    ev(1, "g", "REVENUE_X402", "100", "0.0.1111", "t1"),
    ev(1, "g", "REVENUE_X402", "100", "0.0.2002", "t2"),
    ev(1, "g", "REVENUE_X402", "100", "self", "t3"),
    ev(1, "g", "REVENUE_DEFI", "100", "0.0.1111", "t4"),
    ev(1, "g", "REVENUE_X402", "7", "0.0.5555", "t5"),
  ];
  assert.equal(computeEpochPnl(events, "g", 1, ctx).grossRevenue, 7n);
});

test("I1: EVM-address builder wallet matches case-insensitively", () => {
  const ctx = { builderWallets: ["0xABCDEFabcdefABCDEFabcdefABCDEFabcdefABCD"], fleetAccounts: [] };
  const e = ev(1, "g", "REVENUE_X402", "50", "0xabcdefabcdefabcdefabcdefabcdefabcdefabcd", "t1");
  assert.equal(computeEpochPnl([e], "g", 1, ctx).grossRevenue, 0n);
});

test("dedupe by txRef keeps first occurrence", () => {
  const a = ev(1, "g", "REVENUE_X402", "10", "0.0.1", "same");
  const b = ev(1, "g", "REVENUE_X402", "99", "0.0.2", "same");
  assert.deepEqual(dedupeByTxRef([a, b]), [a]);
});

test("rounding truncates toward zero", () => {
  assert.equal(marginBps(3n, -2n), -6_666n); // -20000/3 = -6666.67 -> -6666, not -6667
  assert.equal(marginBps(3n, 1n), 3_333n);
  assert.equal(nextPrice(7_777n, 0n), 9_721n); // 9721.25
  assert.equal(nextPrice(7_777n, 9_000n), 6_999n); // 6999.3
  assert.equal(marginBps(0n, 5n), -10_000n);
});

test("I4: serialized HCS event is <= 900 bytes and oversize throws", () => {
  const ok = ev(1, "guard-01", "COST_GAS", "-4500", "0.0.123@1700000000.000000001", "0.0.123@1700000000.000000001");
  assert.ok(Buffer.byteLength(serializeHcsEvent(ok), "utf8") <= 900);
  const big = { ...ok, txRef: "x".repeat(900) };
  assert.throws(() => serializeHcsEvent(big), /max 900/);
  const multibyte = { ...ok, counterparty: "€".repeat(300) }; // 900 bytes of counterparty alone
  assert.throws(() => serializeHcsEvent(multibyte), /max 900/);
});

test("serializer rejects self counterparty on REVENUE_X402 and bad reasonHash", () => {
  const e = ev(1, "g", "REVENUE_X402", "10", "self", "t");
  assert.throws(() => serializeHcsEvent(e), /self/);
  assert.throws(() => serializeHcsEvent({ ...e, counterparty: "0.0.5", reasonHash: "0x12" }), /reasonHash/);
});
