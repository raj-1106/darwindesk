import { test } from "node:test";
import assert from "node:assert/strict";
import { EvolutionController } from "../src/runner/EvolutionController.ts";
import { agent, BUILDER, ev, FakeEnsAdapter, FakeHederaAdapter, FakeHookAdapter, freshDb, log, TOPIC, TREASURY } from "./helpers.ts";

function setup(events: ReturnType<typeof ev>[], agents = [agent("a-win"), agent("b-lose"), agent("c-mid")]) {
  log.length = 0;
  const db = freshDb(agents);
  const hedera = new FakeHederaAdapter();
  hedera.preloaded = events;
  const hook = new FakeHookAdapter();
  const ens = new FakeEnsAdapter();
  const ctl = new EvolutionController({ db, hedera, hook, ens, topicId: TOPIC, treasuryId: TREASURY, parentEns: "darwindesk.eth",
    builderWallets: [BUILDER], ensOwnerKey: `0x${"11".repeat(32)}`, spawnInitialTinybars: 100n, now: () => 1_700_000_100 });
  return { db, hedera, hook, ens, ctl };
}
const withLive = async <T>(fn: () => Promise<T>) => {
  process.env.LIVE_MODE = "yes";
  try { return await fn(); } finally { delete process.env.LIVE_MODE; }
};
const winnerEvents = [ev("a-win", "REVENUE_X402", 100_000n, "w1"), ev("b-lose", "COST_INFERENCE", 600_000n, "l1"), ev("c-mid", "REVENUE_X402", 10_000n, "m1")];

test("prunes the loser, runs sweep -> hook -> ENS clear -> ENS prune in order, writes events, spawns a child", async () => {
  const s = setup(winnerEvents);
  const r = await withLive(() => s.ctl.run({ live: true }));
  assert.deepEqual(r.pruned, ["b-lose"]);
  assert.equal(r.failures.length, 0);
  const order = log.filter((l) => /sweep|pruneAgent|setRecords|ens.prune/.test(l));
  assert.match(order[0], /^hedera\.sweep 0\.0\.\d+->0\.0\.8000$/);
  assert.match(order[1], /^hook\.pruneAgent 0x/);
  assert.match(order[2], /^ens\.setRecords b-lose\.darwindesk\.eth {"agent-endpoint\[mcp\]":""}$/);
  assert.equal(order[3], "ens.prune b-lose.darwindesk.eth");
  assert.deepEqual(s.hedera.published.map((e) => e.kind), ["EVOLUTION_PRUNE", "EVOLUTION_SPAWN"]);
  assert.equal(s.db.getAgent("b-lose")!.status, "PRUNED");
  assert.equal(r.spawned, "scout-01");
  assert.equal(s.db.getAgent("scout-01")!.generation, 2);
  assert.equal(s.db.getAgent("scout-01")!.x402QuotePriceMicroUsd, 19_000n); // 95% of 20_000
  assert.equal(s.db.currentEpoch(), 2);
});

test("no child spawn when the best surviving netPnl <= 0", async () => {
  const s = setup([ev("b-lose", "COST_INFERENCE", 600_000n, "l1")]); // a-win and c-mid net 0
  const r = await withLive(() => s.ctl.run({ live: true }));
  assert.deepEqual(r.pruned, ["b-lose"]);
  assert.equal(r.spawned, null);
  assert.deepEqual(s.hedera.published.map((e) => e.kind), ["EVOLUTION_PRUNE"]);
});

test("fail closed: an ENS failure pauses the agent, publishes no PRUNE, and spawns nothing", async () => {
  const s = setup(winnerEvents);
  s.ens.failPrune = true;
  const r = await withLive(() => s.ctl.run({ live: true }));
  assert.deepEqual(r.pruned, []);
  assert.equal(r.failures[0].step, "ens.pruneSubname");
  assert.equal(s.db.getAgent("b-lose")!.status, "PAUSED");
  assert.equal(s.hedera.published.length, 0);
  assert.equal(r.spawned, null);
  assert.equal(s.db.currentEpoch(), 1); // epoch not closed
});

test("never resurrects PRUNED: db refuses, seeding cannot overwrite, and a rerun does not re-prune", async () => {
  const s = setup(winnerEvents);
  await withLive(() => s.ctl.run({ live: true }));
  assert.throws(() => s.db.setAgentStatus("b-lose", "ACTIVE"), /PRUNED/);
  assert.throws(() => s.db.setAgentStatus("b-lose", "PAUSED"), /PRUNED/);
  assert.equal(s.db.addAgent(agent("b-lose")), false);
  assert.equal(s.db.getAgent("b-lose")!.status, "PRUNED");
  log.length = 0;
  const r2 = await withLive(() => s.ctl.run({ live: true }));
  assert.ok(!r2.plannedPrunes.includes("b-lose"));
  assert.ok(!log.some((l) => l.startsWith("hook.pruneAgent")));
});

test("without the live flag the run is a read-only plan: no chain or HCS calls", async () => {
  const s = setup(winnerEvents);
  const r = await s.ctl.run({ live: false });
  assert.equal(r.dryRun, true);
  assert.deepEqual(r.plannedPrunes, ["b-lose"]);
  assert.equal(log.length, 0);
  assert.equal(s.hedera.published.length, 0);
  // per-call flag alone is not enough: LIVE_MODE env missing
  await assert.rejects(() => s.ctl.run({ live: true }), /LIVE_MODE/);
});
