import { createHash } from "node:crypto";
import type { AgentState, HcsEventKind, HcsLedgerEvent, SpawnDecision } from "./types.ts";

export const MAX_FLEET_SIZE = 5;
export const MAX_HCS_BYTES = 900;
export const PRICE_CAP = 250_000n;
export const PRICE_FLOOR = 5_000n;
const REVENUE_KINDS: ReadonlySet<HcsEventKind> = new Set(["REVENUE_X402", "REVENUE_DEFI"]);
const COST_KINDS: ReadonlySet<HcsEventKind> = new Set(["COST_INFERENCE", "COST_GAS"]);
const ALL_KINDS: ReadonlySet<string> = new Set([
  "REVENUE_X402", "REVENUE_DEFI", "COST_INFERENCE", "COST_GAS", "DECISION", "EVOLUTION_PRUNE", "EVOLUTION_SPAWN",
]);

export interface PnlContext {
  /** Builder wallets (Hedera IDs or EVM addresses). Compared case-insensitively. */
  builderWallets: readonly string[];
  /** Each fleet agent's own Hedera account IDs / addresses (I1). */
  fleetAccounts: readonly string[];
}

export interface EpochPnl {
  grossRevenue: bigint;
  totalCost: bigint;
  netPnl: bigint;
  marginBps: bigint;
}

const norm = (s: string): string => s.toLowerCase();
const byId = (a: AgentState, b: AgentState): number => (a.agentId < b.agentId ? -1 : a.agentId > b.agentId ? 1 : 0);

/** Keeps the first event per txRef (spec 5: UNIQUE(tx_ref)). */
export function dedupeByTxRef(events: readonly HcsLedgerEvent[]): HcsLedgerEvent[] {
  const seen = new Set<string>();
  const out: HcsLedgerEvent[] = [];
  for (const e of events) {
    if (seen.has(e.txRef)) continue;
    seen.add(e.txRef);
    out.push(e);
  }
  return out;
}

/** I1: does this event count toward grossRevenue? */
export function countsAsRevenue(e: HcsLedgerEvent, ctx: PnlContext): boolean {
  if (!REVENUE_KINDS.has(e.kind)) return false;
  const cp = norm(e.counterparty);
  if (ctx.builderWallets.some((w) => norm(w) === cp)) return false;
  if (e.kind === "REVENUE_X402") {
    if (cp === "self") return false;
    if (ctx.fleetAccounts.some((w) => norm(w) === cp)) return false;
  }
  return true;
}

function amount(e: HcsLedgerEvent): bigint {
  if (!/^-?\d+$/.test(e.amountMicroUsd)) throw new Error(`bad amountMicroUsd: ${e.amountMicroUsd}`);
  return BigInt(e.amountMicroUsd);
}

export function marginBps(grossRevenue: bigint, netPnl: bigint): bigint {
  if (grossRevenue === 0n) return -10_000n;
  return (netPnl * 10_000n) / grossRevenue; // BigInt division truncates toward zero
}

/** Events must already be deduplicated. */
export function computeEpochPnl(events: readonly HcsLedgerEvent[], agentId: string, epoch: number, ctx: PnlContext): EpochPnl {
  let grossRevenue = 0n;
  let totalCost = 0n;
  for (const e of events) {
    if (e.agentId !== agentId || e.epoch !== epoch) continue;
    if (countsAsRevenue(e, ctx)) grossRevenue += amount(e);
    else if (COST_KINDS.has(e.kind)) {
      const a = amount(e);
      totalCost += a < 0n ? -a : a;
    }
  }
  const netPnl = grossRevenue - totalCost;
  return { grossRevenue, totalCost, netPnl, marginBps: marginBps(grossRevenue, netPnl) };
}

export function nextPrice(currentPrice: bigint, margin: bigint): bigint {
  if (margin < 2_000n) {
    const up = (currentPrice * 125n) / 100n;
    return up < PRICE_CAP ? up : PRICE_CAP;
  }
  if (margin > 6_000n) {
    const down = (currentPrice * 90n) / 100n;
    return down > PRICE_FLOOR ? down : PRICE_FLOOR;
  }
  return currentPrice;
}

export function shouldPrune(agent: AgentState, pnl: EpochPnl, billingCycles: number): boolean {
  if (agent.status !== "ACTIVE") return false;
  if (pnl.netPnl < agent.survivalFloorMicroUsd) return true;
  return pnl.totalCost > 0n && pnl.grossRevenue === 0n && billingCycles >= 3;
}

export interface EvolutionDecision {
  pruned: string[];
  spawn: SpawnDecision | null;
}

export function decideEvolution(
  agents: readonly AgentState[],
  pnlByAgent: ReadonlyMap<string, EpochPnl>,
  billingCycles: Readonly<Record<string, number>>,
): EvolutionDecision {
  const sorted = [...agents].sort(byId);
  const zero: EpochPnl = { grossRevenue: 0n, totalCost: 0n, netPnl: 0n, marginBps: -10_000n };
  const pnlOf = (id: string): EpochPnl => pnlByAgent.get(id) ?? zero;
  const pruned: string[] = [];
  for (const a of sorted) {
    if (shouldPrune(a, pnlOf(a.agentId), billingCycles[a.agentId] ?? 0)) pruned.push(a.agentId);
  }
  const survivors = sorted.filter((a) => a.status === "ACTIVE" && !pruned.includes(a.agentId));
  let best: AgentState | null = null;
  for (const a of survivors) {
    if (best === null || pnlOf(a.agentId).netPnl > pnlOf(best.agentId).netPnl) best = a; // ties: lowest agentId
  }
  let spawn: SpawnDecision | null = null;
  if (
    pruned.length >= 1 && best !== null &&
    pnlOf(best.agentId).netPnl > 0n &&
    survivors.length < MAX_FLEET_SIZE
  ) {
    spawn = {
      parentAgentId: best.agentId,
      generation: best.generation + 1,
      strategyType: best.strategyType,
      x402QuotePriceMicroUsd: (best.x402QuotePriceMicroUsd * 95n) / 100n,
      maxSwapMicroUsd: best.maxSwapMicroUsd,
    };
  }
  return { pruned, spawn };
}

/** JSON with sorted keys, no whitespace; bigint becomes a decimal string. */
export function canonicalJson(value: unknown): string {
  if (typeof value === "bigint") return JSON.stringify(value.toString());
  if (value === null || typeof value !== "object") {
    if (typeof value === "number" && !Number.isInteger(value)) throw new Error("floats are forbidden");
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).filter((k) => obj[k] !== undefined).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(",")}}`;
}

export function sha256Hex(s: string): string {
  return createHash("sha256").update(s, "utf8").digest("hex");
}

export interface FleetSnapshotInput {
  events: readonly HcsLedgerEvent[];
  agents: readonly AgentState[];
  epoch: number;
  builderWallets: readonly string[];
  billingCycles?: Readonly<Record<string, number>>;
}

export function computeFleetSnapshot(input: FleetSnapshotInput) {
  const ctx: PnlContext = {
    builderWallets: input.builderWallets,
    fleetAccounts: input.agents.map((a) => a.hederaAccountId),
  };
  const events = dedupeByTxRef(input.events);
  const agents = [...input.agents].sort(byId);
  const pnlByAgent = new Map<string, EpochPnl>();
  for (const a of agents) pnlByAgent.set(a.agentId, computeEpochPnl(events, a.agentId, input.epoch, ctx));
  const evolution = decideEvolution(agents, pnlByAgent, input.billingCycles ?? {});
  let gross = 0n;
  let cost = 0n;
  const agentSnaps = agents.map((a) => {
    const p = pnlByAgent.get(a.agentId)!;
    gross += p.grossRevenue;
    cost += p.totalCost;
    return {
      agentId: a.agentId,
      status: a.status,
      grossRevenueMicroUsd: p.grossRevenue,
      totalCostMicroUsd: p.totalCost,
      netPnlMicroUsd: p.netPnl,
      marginBps: p.marginBps,
      nextPriceMicroUsd: nextPrice(a.x402QuotePriceMicroUsd, p.marginBps),
      prune: evolution.pruned.includes(a.agentId),
    };
  });
  const snapshot = {
    epoch: input.epoch,
    agents: agentSnaps,
    totals: { grossRevenueMicroUsd: gross, totalCostMicroUsd: cost, netPnlMicroUsd: gross - cost },
    spawn: evolution.spawn,
  };
  const json = canonicalJson(snapshot);
  return { snapshot, canonicalJson: json, stateHash: `0x${sha256Hex(json)}` };
}

/** Validates and serializes an HCS event with fixed key order; throws if > 900 UTF-8 bytes (I4). */
export function serializeHcsEvent(e: HcsLedgerEvent): string {
  if (e.v !== 1) throw new Error("v must be 1");
  if (!Number.isInteger(e.ts) || e.ts < 0) throw new Error("ts must be integer seconds");
  if (!Number.isInteger(e.epoch) || e.epoch < 1) throw new Error("epoch must be integer >= 1");
  if (!ALL_KINDS.has(e.kind)) throw new Error(`unknown kind ${e.kind}`);
  if (!/^-?\d+$/.test(e.amountMicroUsd)) throw new Error("amountMicroUsd must be an integer string");
  if (e.kind === "REVENUE_X402" && e.counterparty.toLowerCase() === "self") throw new Error("self counterparty forbidden for REVENUE_X402");
  if (!/^0x[0-9a-f]{64}$/.test(e.reasonHash)) throw new Error("reasonHash must be 0x + 64 lowercase hex");
  const json = JSON.stringify({
    v: e.v, ts: e.ts, epoch: e.epoch, agentId: e.agentId, kind: e.kind,
    amountMicroUsd: e.amountMicroUsd, counterparty: e.counterparty, txRef: e.txRef, reasonHash: e.reasonHash,
  });
  const bytes = Buffer.byteLength(json, "utf8");
  if (bytes > MAX_HCS_BYTES) throw new Error(`HCS event is ${bytes} bytes, max ${MAX_HCS_BYTES}`);
  return json;
}
