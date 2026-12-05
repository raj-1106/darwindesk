import type { DeskDb } from "./db.ts";
import type { DeskHederaAdapter } from "./adapters/HederaAdapter.ts";
import type { HcsEventKind, HcsLedgerEvent } from "./shared.ts";
import { canonicalJson, sha256Hex } from "./shared.ts";

export const hashOf = (o: unknown): `0x${string}` => `0x${sha256Hex(canonicalJson(o))}`;

export function makeEvent(p: { now: number; epoch: number; agentId: string; kind: HcsEventKind; amount: bigint; counterparty: string; txRef: string; reasonHash: string }): HcsLedgerEvent {
  return { v: 1, ts: p.now, epoch: p.epoch, agentId: p.agentId, kind: p.kind, amountMicroUsd: p.amount.toString(), counterparty: p.counterparty, txRef: p.txRef, reasonHash: p.reasonHash };
}

/** Publishes to HCS (canonical) then caches in SQLite. Throws if HCS publish fails; nothing is cached in that case. */
export async function recordEvent(d: { db: DeskDb; hedera: DeskHederaAdapter; topicId: string }, event: HcsLedgerEvent): Promise<number> {
  const { sequenceNumber, txId } = await d.hedera.publishHcsEvent(d.topicId, event, { live: true });
  d.db.insertEvent(event, { seq: sequenceNumber, txId });
  return sequenceNumber;
}

/** Best-effort cache refresh from the canonical topic. */
export async function syncLedger(d: { db: DeskDb; hedera: DeskHederaAdapter; topicId: string }): Promise<void> {
  for (const m of await d.hedera.fetchHcsMessages(d.topicId)) d.db.insertEvent(m.event, { seq: m.seq, txId: null });
}
