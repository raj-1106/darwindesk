import { DatabaseSync } from "node:sqlite";
import type { AgentState, AgentStatus, HcsLedgerEvent } from "./shared.ts";

/** SQLite is a cache; HCS is canonical (spec 7.2). bigint values are stored as TEXT. */
export class DeskDb {
  readonly sql: DatabaseSync;
  constructor(path = ":memory:") {
    this.sql = new DatabaseSync(path);
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS agents (
        agent_id TEXT PRIMARY KEY, ens_name TEXT NOT NULL, hedera_account_id TEXT NOT NULL, evm_address TEXT NOT NULL,
        strategy_type TEXT NOT NULL, status TEXT NOT NULL, max_swap_micro_usd TEXT NOT NULL,
        x402_quote_price_micro_usd TEXT NOT NULL, survival_floor_micro_usd TEXT NOT NULL, generation INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS ledger_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT, tx_ref TEXT NOT NULL UNIQUE, ts INTEGER NOT NULL, epoch INTEGER NOT NULL,
        agent_id TEXT NOT NULL, kind TEXT NOT NULL, amount_micro_usd TEXT NOT NULL, counterparty TEXT NOT NULL,
        reason_hash TEXT NOT NULL, hcs_seq INTEGER, hcs_tx_id TEXT);
      CREATE TABLE IF NOT EXISTS epochs (
        epoch INTEGER PRIMARY KEY, started_at INTEGER NOT NULL, closed_at INTEGER, state_hash TEXT);
      CREATE TABLE IF NOT EXISTS x402_receipts (
        header_hash TEXT PRIMARY KEY, tx_ref TEXT UNIQUE, agent_id TEXT NOT NULL, payer TEXT, amount_micro_usd TEXT,
        asset TEXT, amount_atomic TEXT, created_at INTEGER NOT NULL, hcs_seq INTEGER);`);
  }

  private rowToAgent(r: any): AgentState {
    return {
      agentId: r.agent_id, ensName: r.ens_name, hederaAccountId: r.hedera_account_id, evmAddress: r.evm_address,
      strategyType: r.strategy_type, status: r.status, maxSwapMicroUsd: BigInt(r.max_swap_micro_usd),
      x402QuotePriceMicroUsd: BigInt(r.x402_quote_price_micro_usd), survivalFloorMicroUsd: BigInt(r.survival_floor_micro_usd),
      generation: r.generation,
    };
  }

  /** Insert-if-absent: never overwrites an existing row, so a seed file cannot resurrect a PRUNED agent. */
  addAgent(a: AgentState): boolean {
    const r = this.sql.prepare(`INSERT OR IGNORE INTO agents VALUES (?,?,?,?,?,?,?,?,?,?)`).run(
      a.agentId, a.ensName, a.hederaAccountId, a.evmAddress, a.strategyType, a.status, a.maxSwapMicroUsd.toString(),
      a.x402QuotePriceMicroUsd.toString(), a.survivalFloorMicroUsd.toString(), a.generation);
    return Number(r.changes) === 1;
  }
  getAgent(id: string): AgentState | undefined {
    const r = this.sql.prepare(`SELECT * FROM agents WHERE agent_id = ?`).get(id);
    return r ? this.rowToAgent(r) : undefined;
  }
  listAgents(): AgentState[] {
    return this.sql.prepare(`SELECT * FROM agents ORDER BY agent_id`).all().map((r) => this.rowToAgent(r));
  }
  /** I3: PRUNED is terminal. */
  setAgentStatus(id: string, status: AgentStatus): void {
    const cur = this.getAgent(id);
    if (!cur) throw new Error(`unknown agent ${id}`);
    if (cur.status === "PRUNED" && status !== "PRUNED") throw new Error(`agent ${id} is PRUNED and can never be reactivated (I3)`);
    this.sql.prepare(`UPDATE agents SET status = ? WHERE agent_id = ?`).run(status, id);
  }

  /** false when tx_ref already exists (UNIQUE). */
  insertEvent(e: HcsLedgerEvent, hcs?: { seq: number | null; txId: string | null }): boolean {
    const r = this.sql.prepare(`INSERT OR IGNORE INTO ledger_events
      (tx_ref, ts, epoch, agent_id, kind, amount_micro_usd, counterparty, reason_hash, hcs_seq, hcs_tx_id) VALUES (?,?,?,?,?,?,?,?,?,?)`)
      .run(e.txRef, e.ts, e.epoch, e.agentId, e.kind, e.amountMicroUsd, e.counterparty, e.reasonHash, hcs?.seq ?? null, hcs?.txId ?? null);
    return Number(r.changes) === 1;
  }
  hasTxRef(txRef: string): boolean {
    return this.sql.prepare(`SELECT 1 FROM ledger_events WHERE tx_ref = ?`).get(txRef) !== undefined;
  }
  private rowToEvent(r: any): HcsLedgerEvent {
    return { v: 1, ts: r.ts, epoch: r.epoch, agentId: r.agent_id, kind: r.kind, amountMicroUsd: r.amount_micro_usd, counterparty: r.counterparty, txRef: r.tx_ref, reasonHash: r.reason_hash };
  }
  allEvents(): HcsLedgerEvent[] {
    return this.sql.prepare(`SELECT * FROM ledger_events ORDER BY id`).all().map((r) => this.rowToEvent(r));
  }
  recentEvents(limit: number): (HcsLedgerEvent & { hcsSeq: number | null })[] {
    return this.sql.prepare(`SELECT * FROM ledger_events ORDER BY id DESC LIMIT ?`).all(limit)
      .map((r: any) => ({ ...this.rowToEvent(r), hcsSeq: r.hcs_seq }));
  }

  currentEpoch(now = Math.floor(Date.now() / 1000)): number {
    const r: any = this.sql.prepare(`SELECT MAX(epoch) AS e FROM epochs`).get();
    if (r.e) return r.e;
    this.sql.prepare(`INSERT INTO epochs (epoch, started_at) VALUES (1, ?)`).run(now);
    return 1;
  }
  closeEpoch(epoch: number, stateHash: string, now: number): number {
    this.sql.prepare(`UPDATE epochs SET closed_at = ?, state_hash = ? WHERE epoch = ?`).run(now, stateHash, epoch);
    this.sql.prepare(`INSERT INTO epochs (epoch, started_at) VALUES (?, ?)`).run(epoch + 1, now);
    return epoch + 1;
  }

  /** Reserve a payment header so a concurrent/replayed copy is rejected. false = already used. */
  reserveHeader(hash: string, agentId: string, now: number): boolean {
    return Number(this.sql.prepare(`INSERT OR IGNORE INTO x402_receipts (header_hash, agent_id, created_at) VALUES (?,?,?)`).run(hash, agentId, now).changes) === 1;
  }
  releaseHeader(hash: string): void {
    this.sql.prepare(`DELETE FROM x402_receipts WHERE header_hash = ? AND tx_ref IS NULL`).run(hash);
  }
  finalizeReceipt(hash: string, r: { txRef: string; payer: string; amountMicroUsd: bigint; asset: string; amountAtomic: bigint; hcsSeq: number | null }): void {
    this.sql.prepare(`UPDATE x402_receipts SET tx_ref=?, payer=?, amount_micro_usd=?, asset=?, amount_atomic=?, hcs_seq=? WHERE header_hash=?`)
      .run(r.txRef, r.payer, r.amountMicroUsd.toString(), r.asset, r.amountAtomic.toString(), r.hcsSeq, hash);
  }
}
