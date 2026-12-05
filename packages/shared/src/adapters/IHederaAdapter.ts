import type { DefiAction, HcsLedgerEvent } from "../types.ts";

export interface IHederaAdapter {
  createAgentAccount(initialHbarTinybars: bigint): Promise<{ accountId: string; evmAddress: `0x${string}` }>;
  publishHcsEvent(topicId: string, event: HcsLedgerEvent): Promise<{ sequenceNumber: number; txId: string }>;
  fetchHcsEvents(topicId: string): Promise<HcsLedgerEvent[]>;
  verifyAndSettleX402(paymentHeader: string, expectedMicroUsd: bigint, payTo: string): Promise<{ txId: string; payer: string }>;
  payX402Resource(url: string, fromAccountId: string): Promise<{ txId: string; costMicroUsd: bigint; body: unknown }>;
  executeDefiAction(agentAccountId: string, action: DefiAction): Promise<{ txId: string; realizedDeltaMicroUsd: bigint }>;
  sweepBalance(fromAccountId: string, toAccountId: string): Promise<{ txId: string; sweptTinybars: bigint }>;
}
