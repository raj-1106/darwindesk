import type { HcsLedgerEvent } from "./shared.ts";

const KINDS = new Set(["REVENUE_X402", "REVENUE_DEFI", "COST_INFERENCE", "COST_GAS", "DECISION", "EVOLUTION_PRUNE", "EVOLUTION_SPAWN"]);

/** Returns the event if `o` has the HcsLedgerEvent shape, else null (foreign/garbage topic messages are skipped). */
export function parseHcsEvent(o: any): HcsLedgerEvent | null {
  if (!o || o.v !== 1 || !Number.isInteger(o.ts) || !Number.isInteger(o.epoch) || o.epoch < 1) return null;
  if (!KINDS.has(o.kind) || typeof o.agentId !== "string" || typeof o.counterparty !== "string" || typeof o.txRef !== "string") return null;
  if (typeof o.amountMicroUsd !== "string" || !/^-?\d+$/.test(o.amountMicroUsd)) return null;
  if (typeof o.reasonHash !== "string" || !/^0x[0-9a-f]{64}$/.test(o.reasonHash)) return null;
  return { v: 1, ts: o.ts, epoch: o.epoch, agentId: o.agentId, kind: o.kind, amountMicroUsd: o.amountMicroUsd, counterparty: o.counterparty, txRef: o.txRef, reasonHash: o.reasonHash };
}

/** Deterministic order so replay is independent of input order (I5). */
export function sortEvents(events: readonly HcsLedgerEvent[]): HcsLedgerEvent[] {
  const key = (e: HcsLedgerEvent) => [String(e.ts).padStart(15, "0"), String(e.epoch).padStart(9, "0"), e.txRef, e.kind, e.agentId, e.amountMicroUsd, e.counterparty, e.reasonHash].join("|");
  return [...events].sort((a, b) => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0));
}
