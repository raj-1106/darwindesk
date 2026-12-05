// Test doubles live ONLY here (and in *.test.ts). Production wiring never imports this file.
import { DeskDb } from "../src/db.ts";
import { RiskDecisionEngine } from "../src/runner/RiskDecisionEngine.ts";
import type { PriceFeed, PriceQuote } from "../src/runner/RiskDecisionEngine.ts";
import type { DeskHederaAdapter, HcsMessage, X402Requirements } from "../src/adapters/HederaAdapter.ts";
import type { DeskHookAdapter } from "../src/adapters/UniswapHookAdapter.ts";
import type { AgentState, HcsLedgerEvent, IEnsAdapter } from "../src/shared.ts";
import { PaymentInvalidError } from "../src/guard.ts";

export const TOPIC = "0.0.9999";
export const TREASURY = "0.0.8000";
export const BUILDER = "0.0.7777";
export const log: string[] = [];

export function agent(id: string, over: Partial<AgentState> = {}): AgentState {
  return {
    agentId: id, ensName: `${id}.darwindesk.eth`, hederaAccountId: `0.0.${1000 + id.charCodeAt(0)}`,
    evmAddress: `0x${id.charCodeAt(0).toString(16).padStart(40, "0")}` as `0x${string}`, strategyType: "SIGNAL_SCOUT", status: "ACTIVE",
    maxSwapMicroUsd: 50_000_000n, x402QuotePriceMicroUsd: 20_000n, survivalFloorMicroUsd: -500_000n, generation: 1, ...over,
  };
}

export function ev(agentId: string, kind: HcsLedgerEvent["kind"], amount: bigint, txRef: string, counterparty = "0.0.5555", epoch = 1): HcsLedgerEvent {
  return { v: 1, ts: 1_700_000_000, epoch, agentId, kind, amountMicroUsd: amount.toString(), counterparty, txRef, reasonHash: `0x${"ab".repeat(32)}` };
}

export class FakePriceFeed implements PriceFeed {
  async getQuote(pair: string): Promise<PriceQuote> {
    return { pair, source: "fake", priceMicroUsd: 50_000n, probeImpactBps: 400n, asOf: 1_700_000_000 };
  }
}
export const fakeEngine = () => new RiskDecisionEngine(new FakePriceFeed());

export class FakeHederaAdapter implements DeskHederaAdapter {
  published: HcsLedgerEvent[] = [];
  preloaded: HcsLedgerEvent[] = [];
  verifyCalls = 0;
  settleCalls = 0;
  payer = "0.0.4242";
  settleError: Error | null = null;
  nextTx = 1;
  fixedTxId: string | null = null;

  async buildRequirements(micro: bigint, payTo: string): Promise<X402Requirements> {
    return { scheme: "exact", network: "hedera:testnet", amount: micro.toString(), asset: "0.0.0", payTo, maxTimeoutSeconds: 300, extra: { feePayer: "0.0.1" } };
  }
  async verifyX402(header: string): Promise<{ payer: string }> {
    this.verifyCalls++;
    if (header === "invalid") throw new PaymentInvalidError("bad signature");
    return { payer: this.payer };
  }
  async settleX402(): Promise<{ txId: string; payer: string }> {
    this.settleCalls++;
    if (this.settleError) throw this.settleError;
    return { txId: this.fixedTxId ?? `0.0.4242@1700000000.${String(this.nextTx++).padStart(9, "0")}`, payer: this.payer };
  }
  async verifyAndSettleX402(h: string, m: bigint, p: string) { await this.verifyX402(h); return this.settleX402(); }
  async publishHcsEvent(_t: string, e: HcsLedgerEvent) { this.published.push(e); return { sequenceNumber: this.published.length, txId: `hcs-${this.published.length}` }; }
  async fetchHcsEvents(): Promise<HcsLedgerEvent[]> { return [...this.preloaded, ...this.published]; }
  async fetchHcsMessages(): Promise<HcsMessage[]> { return []; }
  async createAgentAccount() { log.push("hedera.createAgentAccount"); return { accountId: "0.0.6001", evmAddress: "0x00000000000000000000000000000000000060a1" as const }; }
  async payX402Resource(): Promise<{ txId: string; costMicroUsd: bigint; body: unknown }> { throw new Error("not used"); }
  async executeDefiAction(): Promise<{ txId: string; realizedDeltaMicroUsd: bigint }> { throw new Error("not used"); }
  async sweepBalance(from: string, to: string) { log.push(`hedera.sweep ${from}->${to}`); return { txId: "0.0.8000@1.1", sweptTinybars: 5n }; }
}

export class FakeHookAdapter implements DeskHookAdapter {
  failPrune = false;
  async setAgentPolicy() { log.push("hook.setAgentPolicy"); return `0x${"01".repeat(32)}` as `0x${string}`; }
  async pruneAgent(a: `0x${string}`) { if (this.failPrune) throw new Error("hook revert"); log.push(`hook.pruneAgent ${a}`); return `0x${"02".repeat(32)}` as `0x${string}`; }
  async executeGuardedSwap() { return { txHash: `0x${"03".repeat(32)}` as `0x${string}`, allowed: true }; }
}

export class FakeEnsAdapter implements IEnsAdapter {
  failPrune = false;
  async mintSubname(_p: string, label: string) { log.push(`ens.mint ${label}`); return { txHash: `0x${"04".repeat(32)}` as `0x${string}`, ensName: `${label}.darwindesk.eth` }; }
  async grantRecordEditRole() { log.push("ens.grant"); return { txHash: `0x${"05".repeat(32)}` as `0x${string}` }; }
  async setAgentRecords(name: string, rec: Record<string, string>) { log.push(`ens.setRecords ${name} ${JSON.stringify(rec)}`); return { txHash: `0x${"06".repeat(32)}` as `0x${string}` }; }
  async resolveAgentProfile(ensName: string) { return { ensName, evmAddress: null, agentRegistration: null, agentContext: null, mcpEndpoint: null, a2aEndpoint: null }; }
  async pruneSubname(name: string) { if (this.failPrune) throw new Error("ens revert"); log.push(`ens.prune ${name}`); return { txHash: `0x${"07".repeat(32)}` as `0x${string}` }; }
}

export function freshDb(agents: AgentState[]): DeskDb {
  const db = new DeskDb();
  for (const a of agents) db.addAgent(a);
  return db;
}
