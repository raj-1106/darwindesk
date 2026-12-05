import { Router } from "express";
import type { NextFunction, Request, Response } from "express";
import { createHash, timingSafeEqual } from "node:crypto";
import type { DeskDb } from "../db.ts";
import type { DeskHederaAdapter } from "../adapters/HederaAdapter.ts";
import type { DeskHookAdapter } from "../adapters/UniswapHookAdapter.ts";
import type { RiskDecisionEngine } from "../runner/RiskDecisionEngine.ts";
import type { EvolutionController } from "../runner/EvolutionController.ts";
import type { IEnsAdapter } from "../shared.ts";
import { computeFleetSnapshot } from "../shared.ts";
import { sortEvents } from "../hcs.ts";
import { LiveGuardError, UpstreamError } from "../guard.ts";
import { hashOf, makeEvent, recordEvent, syncLedger } from "../ledger.ts";
import { txLink } from "./links.ts";

export interface FleetDeps {
  db: DeskDb;
  hedera: DeskHederaAdapter;
  hook: DeskHookAdapter;
  ens: IEnsAdapter;
  engine: RiskDecisionEngine;
  evolution: EvolutionController;
  topicId: string;
  network: "testnet" | "mainnet";
  parentEns: string;
  builderWallets: readonly string[];
  adminKey: string | undefined;
  /** LIVE_MODE=yes and not DEMO_READONLY. */
  live: boolean;
  demoReadonly: boolean;
  evmExplorer: string;
  evmNetwork: string;
  syncTtlMs?: number;
  now?: () => number;
}

/** Constant-time compare: hash both sides so lengths match, then timingSafeEqual. */
export function adminKeyMatches(given: string | undefined, expected: string | undefined): boolean {
  if (!given || !expected) return false;
  const h = (s: string) => createHash("sha256").update(s).digest();
  return timingSafeEqual(h(given), h(expected));
}

export function fleetRouter(d: FleetDeps): Router {
  const r = Router();
  const now = () => (d.now ?? (() => Math.floor(Date.now() / 1000)))();
  let lastSync = 0;
  let syncError: string | null = null;
  async function refresh() {
    if (Date.now() - lastSync < (d.syncTtlMs ?? 10_000)) return;
    lastSync = Date.now();
    try { await syncLedger(d); syncError = null; } catch (e) { syncError = (e as Error).message; } // serve cache, flag stale
  }

  const writeGate = (req: Request, res: Response, next: NextFunction) => {
    if (d.demoReadonly) return void res.status(503).json({ error: "demo_readonly", message: "write routes are disabled (DEMO_READONLY=yes)" });
    if (!adminKeyMatches(req.get("X-ADMIN-KEY"), d.adminKey)) return void res.status(401).json({ error: "unauthorized" });
    next();
  };
  const fail = (res: Response, e: unknown) => {
    if (e instanceof LiveGuardError) return void res.status(503).json({ error: "writes_disabled", message: e.message });
    if (e instanceof UpstreamError) return void res.status(503).json({ error: "upstream_unavailable", message: e.message });
    console.error(JSON.stringify({ evt: "route_error", error: (e as Error).message }));
    return void res.status(500).json({ error: "internal_error" });
  };

  r.get("/api/health", (_req, res) => {
    res.json({ ok: true, network: d.network, hcsTopicId: d.topicId, activeAgents: d.db.listAgents().filter((a) => a.status === "ACTIVE").length, demoReadonly: d.demoReadonly, live: d.live });
  });

  r.get("/api/fleet", async (_req, res) => {
    await refresh();
    const epoch = d.db.currentEpoch();
    const { snapshot, stateHash } = computeFleetSnapshot({ events: sortEvents(d.db.allEvents()), agents: d.db.listAgents(), epoch, builderWallets: d.builderWallets });
    const j = JSON.parse(JSON.stringify({ epoch, stateHash, agents: snapshot.agents, totals: snapshot.totals, stale: syncError !== null },
      (_k, v) => (typeof v === "bigint" ? v.toString() : v)));
    res.json(j);
  });

  r.get("/api/ledger", async (req, res) => {
    await refresh();
    const limit = Math.min(Math.max(Number.parseInt(String(req.query.limit ?? "50"), 10) || 50, 1), 200);
    const links = { hederaNetwork: d.network, evmExplorer: d.evmExplorer, evmNetwork: d.evmNetwork };
    res.json({ stale: syncError !== null, events: d.db.recentEvents(limit).map((e) => ({ ...e, link: txLink(e.txRef, links) })) });
  });

  r.get("/api/ens/resolve/:ensName", async (req, res) => {
    const name = String(req.params.ensName).toLowerCase();
    if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(name) || !name.endsWith(`.${d.parentEns}`)) return void res.status(400).json({ error: "bad_ens_name" });
    try { res.json({ ...(await d.ens.resolveAgentProfile(name)), resolvedLive: true }); }
    catch (e) { res.status(503).json({ error: "ens_unavailable", message: (e as Error).message }); }
  });

  r.post("/api/evolution/run", writeGate, async (req, res) => {
    const live = req.body?.live === true; // per-call flag; absent = read-only plan
    if (live && !d.live) return void res.status(503).json({ error: "writes_disabled", message: "LIVE_MODE is not enabled" });
    try { res.json(JSON.parse(JSON.stringify(await d.evolution.run({ live }), (_k, v) => (typeof v === "bigint" ? v.toString() : v)))); }
    catch (e) { fail(res, e); }
  });

  r.post("/api/agents/:agentId/defi-tick", writeGate, async (req, res) => {
    const agent = d.db.getAgent(String(req.params.agentId));
    if (!agent) return void res.status(404).json({ error: "unknown_agent" });
    if (agent.status !== "ACTIVE") return void res.status(409).json({ error: "agent_not_active", status: agent.status });
    const live = req.body?.live === true;
    if (live && !d.live) return void res.status(503).json({ error: "writes_disabled", message: "LIVE_MODE is not enabled" });
    try {
      const decision = await d.engine.decide("HBAR-USDC");
      if (!live) return void res.json({ dryRun: true, decision });
      const venue = req.body?.venue === "uniswap" ? "uniswap" : "hedera";
      if (decision.liquidationRisk === "HIGH") return void res.json({ executed: false, reason: "risk HIGH, no action", decision });
      let amount: bigint;
      try { amount = BigInt(req.body?.amount); } catch { return void res.status(400).json({ error: "amount must be an integer string" }); }
      if (amount <= 0n) return void res.status(400).json({ error: "amount must be positive" });
      const epoch = d.db.currentEpoch();
      const ctx = { db: d.db, hedera: d.hedera, topicId: d.topicId };
      let txRef: string;
      let kind: "REVENUE_DEFI" | "COST_GAS" | null = null;
      let delta = 0n;
      if (venue === "uniswap") {
        const out = await d.hook.executeGuardedSwap(agent.evmAddress, true, -amount, { live: true });
        if (!out.allowed) return void res.json({ executed: false, blocked: true, revertReason: out.revertReason, txHash: out.txHash === "0x" + "0".repeat(64) ? null : out.txHash, decision });
        txRef = out.txHash;
      } else {
        const minOut = (BigInt(decision.inputs.priceMicroUsd) * amount * BigInt(10_000 - decision.recommendedMaxSlippageBps)) / (100_000_000n * 10_000n);
        const out = await d.hedera.executeDefiAction(agent.hederaAccountId, { kind: "SWAP_HBAR_USDC", params: { amountInTinybars: amount.toString(), minOutMicroUsdc: minOut.toString() } }, { live: true });
        txRef = out.txId;
        delta = out.realizedDeltaMicroUsd;
        kind = delta >= 0n ? "REVENUE_DEFI" : "COST_GAS"; // a realized loss is booked as cost; gas fee itself is not reported by the adapter
      }
      const seqs = [await recordEvent(ctx, makeEvent({ now: now(), epoch, agentId: agent.agentId, kind: "DECISION", amount: 0n, counterparty: "self", txRef: `decision:${txRef}`, reasonHash: decision.reasonHash }))];
      if (kind) seqs.push(await recordEvent(ctx, makeEvent({ now: now(), epoch, agentId: agent.agentId, kind, amount: delta < 0n ? -delta : delta, counterparty: "saucerswap-v2", txRef, reasonHash: hashOf({ txRef, delta }) })));
      res.json({ executed: true, venue, txRef, realizedDeltaMicroUsd: delta.toString(), hcsSeqs: seqs, decision });
    } catch (e) { fail(res, e); }
  });
  return r;
}
