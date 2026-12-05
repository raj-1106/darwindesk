import { Router } from "express";
import type { Request, Response } from "express";
import { createHash } from "node:crypto";
import type { DeskDb } from "../db.ts";
import type { DeskHederaAdapter } from "../adapters/HederaAdapter.ts";
import type { RiskDecisionEngine } from "../runner/RiskDecisionEngine.ts";
import type { AgentState } from "../shared.ts";
import { LiveGuardError, PaymentInvalidError, UpstreamError } from "../guard.ts";
import { hashOf, makeEvent, recordEvent } from "../ledger.ts";
import { hashscanTopicUrl } from "./links.ts";

export interface X402Deps {
  db: DeskDb;
  hedera: DeskHederaAdapter;
  engine: RiskDecisionEngine;
  topicId: string;
  network: "testnet" | "mainnet";
  asset: "HBAR" | "USDC";
  builderWallets: readonly string[];
  /** True only when LIVE_MODE=yes and not DEMO_READONLY. Paid requests are refused otherwise. */
  live: boolean;
  /** Optional paid inference resource (x402). Cost is recorded only when a real payment tx comes back. */
  inferenceUrl?: string;
  now?: () => number;
}

const norm = (s: string) => s.toLowerCase();

export function x402Router(d: X402Deps): Router {
  const r = Router();
  const now = () => (d.now ?? (() => Math.floor(Date.now() / 1000)))();

  async function send402(req: Request, res: Response, agent: AgentState, error: string) {
    const requirements = await d.hedera.buildRequirements(agent.x402QuotePriceMicroUsd, agent.hederaAccountId);
    const body = {
      x402Version: 2, error,
      resource: { url: req.originalUrl, description: "DarwinDesk risk quote", mimeType: "application/json" },
      accepts: [{ ...requirements, maxAmountRequired: requirements.amount }],
    };
    res.status(402).set("PAYMENT-REQUIRED", Buffer.from(JSON.stringify(body)).toString("base64")).json(body);
  }

  r.get("/api/x402/risk-quote/:agentId", async (req, res) => {
    const agent = d.db.getAgent(String(req.params.agentId));
    if (!agent) return void res.status(404).json({ error: "unknown_agent" });
    if (agent.status !== "ACTIVE") return void res.status(410).json({ error: "agent_not_active", status: agent.status });
    const pair = String(req.query.pair ?? "HBAR-USDC");
    if (!/^[A-Z]{2,6}-[A-Z]{2,6}$/.test(pair)) return void res.status(400).json({ error: "bad_pair" });

    const header = req.get("PAYMENT-SIGNATURE") ?? req.get("X-PAYMENT");
    try {
      if (!header) return await send402(req, res, agent, "payment_required");
      if (!d.live) return void res.status(503).json({ error: "writes_disabled", message: "LIVE_MODE is not enabled or server is read-only" });

      const headerHash = createHash("sha256").update(header).digest("hex");
      if (!d.db.reserveHeader(headerHash, agent.agentId, now())) return void res.status(409).json({ error: "payment_already_used" });
      let finalized = false;
      try {
        const price = agent.x402QuotePriceMicroUsd;
        const { payer } = await d.hedera.verifyX402(header, price, agent.hederaAccountId, { live: true });
        // I1: refuse builder / fleet counterparties BEFORE settling so no money moves for non-revenue.
        const fleet = d.db.listAgents().map((a) => norm(a.hederaAccountId));
        if (d.builderWallets.some((w) => norm(w) === norm(payer)) || fleet.includes(norm(payer))) {
          return void res.status(403).json({ error: "counterparty_not_eligible", message: "builder and fleet payers do not count as revenue (I1)" });
        }
        const decision = await d.engine.decide(pair); // before settle: never take money without being able to serve
        const { txId, payer: settledPayer } = await d.hedera.settleX402(header, price, agent.hederaAccountId, { live: true });
        if (d.db.hasTxRef(txId)) return void res.status(409).json({ error: "payment_already_used", txId });
        finalized = true;

        const epoch = d.db.currentEpoch();
        const ctx = { db: d.db, hedera: d.hedera, topicId: d.topicId };
        const events = [makeEvent({ now: now(), epoch, agentId: agent.agentId, kind: "REVENUE_X402", amount: price, counterparty: settledPayer || payer, txRef: txId,
          reasonHash: hashOf({ txId, pair, price, decision: decision.reasonHash }) })];
        if (d.inferenceUrl) {
          try {
            const paid = await d.hedera.payX402Resource(d.inferenceUrl, agent.hederaAccountId, { live: true });
            events.push(makeEvent({ now: now(), epoch, agentId: agent.agentId, kind: "COST_INFERENCE", amount: paid.costMicroUsd, counterparty: new URL(d.inferenceUrl).host,
              txRef: paid.txId, reasonHash: hashOf({ inferenceTx: paid.txId, decision: decision.reasonHash }) }));
          } catch (e) { console.error(JSON.stringify({ evt: "inference_payment_failed", error: (e as Error).message })); }
        }
        events.push(makeEvent({ now: now(), epoch, agentId: agent.agentId, kind: "DECISION", amount: 0n, counterparty: "self", txRef: `decision:${txId}`, reasonHash: decision.reasonHash }));

        let hcsSeq: number | null = null;
        let ledgerPending = false;
        for (const ev of events) {
          try {
            const seq = await recordEvent(ctx, ev);
            if (ev.kind === "REVENUE_X402") hcsSeq = seq;
          } catch (e) {
            ledgerPending = true;
            d.db.insertEvent(ev, { seq: null, txId: null }); // cached only; HCS publish must be retried by an operator
            console.error(JSON.stringify({ evt: "hcs_publish_failed", txRef: ev.txRef, error: (e as Error).message }));
          }
        }
        d.db.finalizeReceipt(headerHash, { txRef: txId, payer: settledPayer || payer, amountMicroUsd: price, asset: d.asset,
          amountAtomic: BigInt((await d.hedera.buildRequirements(price, agent.hederaAccountId)).amount), hcsSeq });
        return void res.status(200).json({
          agentId: agent.agentId, ensName: agent.ensName, pair, riskScore: decision.riskScore,
          recommendedMaxSlippageBps: decision.recommendedMaxSlippageBps, liquidationRisk: decision.liquidationRisk,
          hcsSeq, hashScanUrl: hashscanTopicUrl(d.network, d.topicId), ...(ledgerPending ? { ledgerPending: true } : {}),
        });
      } finally {
        if (!finalized) d.db.releaseHeader(headerHash);
      }
    } catch (e) {
      if (e instanceof PaymentInvalidError) return await send402(req, res, agent, e.message).catch(() => void res.status(402).json({ error: e.message }));
      if (e instanceof UpstreamError) return void res.status(503).json({ error: "upstream_unavailable", message: e.message });
      if (e instanceof LiveGuardError) return void res.status(503).json({ error: "writes_disabled", message: e.message });
      console.error(JSON.stringify({ evt: "x402_route_error", error: (e as Error).message }));
      return void res.status(500).json({ error: "internal_error" });
    }
  });
  return r;
}
