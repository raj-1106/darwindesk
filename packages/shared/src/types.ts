export type StrategyType = "LIQUIDATION_GUARD" | "VOLATILITY_MAKER" | "SIGNAL_SCOUT";
export type AgentStatus = "ACTIVE" | "PAUSED" | "PRUNED";

export interface AgentState {
  agentId: string;
  ensName: string;
  hederaAccountId: string;
  evmAddress: `0x${string}`;
  strategyType: StrategyType;
  status: AgentStatus;
  maxSwapMicroUsd: bigint;
  x402QuotePriceMicroUsd: bigint;
  survivalFloorMicroUsd: bigint;
  generation: number;
}

export type HcsEventKind =
  | "REVENUE_X402"
  | "REVENUE_DEFI"
  | "COST_INFERENCE"
  | "COST_GAS"
  | "DECISION"
  | "EVOLUTION_PRUNE"
  | "EVOLUTION_SPAWN";

export interface HcsLedgerEvent {
  v: 1;
  ts: number;
  epoch: number;
  agentId: string;
  kind: HcsEventKind;
  amountMicroUsd: string;
  counterparty: string;
  txRef: string;
  reasonHash: string;
}

export interface DefiAction {
  kind: string;
  params: Record<string, string>;
}

export interface ResolvedEnsAgentProfile {
  ensName: string;
  evmAddress: string | null;
  agentRegistration: string | null;
  agentContext: string | null;
  mcpEndpoint: string | null;
  a2aEndpoint: string | null;
}

export interface SpawnDecision {
  parentAgentId: string;
  generation: number;
  strategyType: StrategyType;
  x402QuotePriceMicroUsd: bigint;
  maxSwapMicroUsd: bigint;
}
