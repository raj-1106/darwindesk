import type { AgentState, HcsEventKind, HcsLedgerEvent } from "./types.ts";

const H = "0x" + "ab".repeat(32);

export function ev(
  epoch: number, agentId: string, kind: HcsEventKind, amountMicroUsd: string, counterparty: string, txRef: string,
): HcsLedgerEvent {
  return { v: 1, ts: 1_700_000_000 + epoch, epoch, agentId, kind, amountMicroUsd, counterparty, txRef, reasonHash: H };
}

export function agent(agentId: string, hederaAccountId: string, price: bigint, overrides: Partial<AgentState> = {}): AgentState {
  return {
    agentId,
    ensName: `${agentId}.darwindesk.eth`,
    hederaAccountId,
    evmAddress: "0x0000000000000000000000000000000000000001",
    strategyType: "LIQUIDATION_GUARD",
    status: "ACTIVE",
    maxSwapMicroUsd: 50_000_000n,
    x402QuotePriceMicroUsd: price,
    survivalFloorMicroUsd: -500_000n,
    generation: 1,
    ...overrides,
  };
}

export const BUILDER_WALLETS = ["0.0.1111"];

export interface GoldenVector {
  name: string;
  epoch: number;
  agents: AgentState[];
  events: HcsLedgerEvent[];
  billingCycles: Record<string, number>;
  expected: {
    agents: Record<string, { gross: bigint; cost: bigint; net: bigint; marginBps: bigint; nextPrice: bigint; prune: boolean }>;
    spawn: { parentAgentId: string; generation: number; price: bigint; maxSwap: bigint } | null;
    stateHash: string;
  };
}

/** A: healthy fleet, one loser pruned, best agent spawns a child. */
export const vectorA: GoldenVector = {
  name: "A healthy fleet + prune + spawn",
  epoch: 1,
  agents: [
    agent("guard-01", "0.0.2001", 20_000n),
    agent("maker-02", "0.0.2002", 20_000n, { strategyType: "VOLATILITY_MAKER" }),
    agent("scout-03", "0.0.2003", 20_000n, { strategyType: "SIGNAL_SCOUT" }),
  ],
  events: [
    ev(1, "guard-01", "REVENUE_X402", "100000", "0.0.9001", "tx-a1"),
    ev(1, "guard-01", "REVENUE_X402", "50000", "0.0.9002", "tx-a2"),
    ev(1, "guard-01", "COST_INFERENCE", "-30000", "0.0.8001", "tx-a3"),
    ev(1, "guard-01", "COST_GAS", "-4500", "0x00000000000000000000000000000000000000aa", "tx-a4"),
    ev(1, "maker-02", "REVENUE_DEFI", "40000", "0x00000000000000000000000000000000000000bb", "tx-a5"),
    ev(1, "maker-02", "COST_GAS", "-30000", "0x00000000000000000000000000000000000000aa", "tx-a6"),
    ev(1, "scout-03", "COST_INFERENCE", "-600000", "0.0.8001", "tx-a7"),
    ev(1, "guard-01", "DECISION", "0", "self", "tx-a8"),
    ev(2, "guard-01", "REVENUE_X402", "999999", "0.0.9001", "tx-a9"), // other epoch: ignored
  ],
  billingCycles: {},
  expected: {
    agents: {
      "guard-01": { gross: 150_000n, cost: 34_500n, net: 115_500n, marginBps: 7_700n, nextPrice: 18_000n, prune: false },
      "maker-02": { gross: 40_000n, cost: 30_000n, net: 10_000n, marginBps: 2_500n, nextPrice: 20_000n, prune: false },
      "scout-03": { gross: 0n, cost: 600_000n, net: -600_000n, marginBps: -10_000n, nextPrice: 25_000n, prune: true },
    },
    spawn: { parentAgentId: "guard-01", generation: 2, price: 19_000n, maxSwap: 50_000_000n },
    stateHash: "0xcee681342b337c29695ef8d4a0ed93b2ad71715d385abe8469a1f3bc5ef8cc3c",
  },
};

/** B: wash trading (I1) and duplicate txRef; low margin raises price; no prune, no spawn. */
export const vectorB: GoldenVector = {
  name: "B wash revenue excluded + duplicate txRef",
  epoch: 1,
  agents: [
    agent("guard-01", "0.0.2001", 20_000n),
    agent("maker-02", "0.0.2002", 20_000n, { strategyType: "VOLATILITY_MAKER" }),
  ],
  events: [
    ev(1, "guard-01", "REVENUE_X402", "500000", "0.0.1111", "tx-b1"), // builder wallet
    ev(1, "guard-01", "REVENUE_X402", "200000", "0.0.2002", "tx-b2"), // fleet agent account
    ev(1, "guard-01", "REVENUE_X402", "300000", "self", "tx-b3"), // self
    ev(1, "guard-01", "REVENUE_X402", "80000", "0.0.7000", "tx-b4"),
    ev(1, "guard-01", "REVENUE_X402", "80000", "0.0.7000", "tx-b4"), // duplicate txRef
    ev(1, "guard-01", "COST_INFERENCE", "-100000", "0.0.8001", "tx-b5"),
  ],
  billingCycles: {},
  expected: {
    agents: {
      "guard-01": { gross: 80_000n, cost: 100_000n, net: -20_000n, marginBps: -2_500n, nextPrice: 25_000n, prune: false },
      "maker-02": { gross: 0n, cost: 0n, net: 0n, marginBps: -10_000n, nextPrice: 25_000n, prune: false },
    },
    spawn: null,
    stateHash: "0xb14b901ab4b5f4d57639ac3950b2408dc5d488eaea687dc9fb76620bd94022f5",
  },
};

/** C: price cap and floor, prune by zero-revenue-after-3-cycles, spawn from best. */
export const vectorC: GoldenVector = {
  name: "C price cap/floor + no-revenue prune",
  epoch: 3,
  agents: [
    agent("a-cap", "0.0.3001", 240_000n),
    agent("b-floor", "0.0.3002", 5_500n, { generation: 2, maxSwapMicroUsd: 25_000_000n }),
    agent("c-dead", "0.0.3003", 20_000n),
  ],
  events: [
    ev(3, "a-cap", "REVENUE_DEFI", "100000", "0x00000000000000000000000000000000000000bb", "tx-c1"),
    ev(3, "a-cap", "COST_GAS", "-90000", "0x00000000000000000000000000000000000000aa", "tx-c2"),
    ev(3, "b-floor", "REVENUE_X402", "100000", "0.0.9001", "tx-c3"),
    ev(3, "b-floor", "COST_INFERENCE", "-10000", "0.0.8001", "tx-c4"),
    ev(3, "c-dead", "COST_INFERENCE", "-100000", "0.0.8001", "tx-c5"),
  ],
  billingCycles: { "c-dead": 3, "a-cap": 3, "b-floor": 3 },
  expected: {
    agents: {
      "a-cap": { gross: 100_000n, cost: 90_000n, net: 10_000n, marginBps: 1_000n, nextPrice: 250_000n, prune: false },
      "b-floor": { gross: 100_000n, cost: 10_000n, net: 90_000n, marginBps: 9_000n, nextPrice: 5_000n, prune: false },
      "c-dead": { gross: 0n, cost: 100_000n, net: -100_000n, marginBps: -10_000n, nextPrice: 25_000n, prune: true },
    },
    spawn: { parentAgentId: "b-floor", generation: 3, price: 5_225n, maxSwap: 25_000_000n },
    stateHash: "0xe37cb71436ff9829d7552efd9f3023eb05b58f4629db99a0436a5dcf05f33504",
  },
};

export const GOLDEN_VECTORS: GoldenVector[] = [vectorA, vectorB, vectorC];
