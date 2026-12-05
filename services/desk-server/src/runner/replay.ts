import type { AgentState, HcsLedgerEvent } from "../shared.ts";
import { computeFleetSnapshot } from "../shared.ts";
import { sortEvents } from "../hcs.ts";

/** Agents reconstructed from the topic alone (no DB): defaults from spec 5; PRUNED if an EVOLUTION_PRUNE exists. */
export function deriveAgents(events: readonly HcsLedgerEvent[]): AgentState[] {
  const ids = [...new Set(events.map((e) => e.agentId))].sort();
  const pruned = new Set(events.filter((e) => e.kind === "EVOLUTION_PRUNE").map((e) => e.agentId));
  return ids.map((agentId) => ({
    agentId, ensName: `${agentId}.darwindesk.eth`, hederaAccountId: "unknown", evmAddress: "0x0000000000000000000000000000000000000000" as const,
    strategyType: "SIGNAL_SCOUT" as const, status: pruned.has(agentId) ? ("PRUNED" as const) : ("ACTIVE" as const),
    maxSwapMicroUsd: 50_000_000n, x402QuotePriceMicroUsd: 20_000n, survivalFloorMicroUsd: -500_000n, generation: 1,
  }));
}

/** Order-independent: input is sorted canonically before the shared engine runs (I5). */
export function replay(events: readonly HcsLedgerEvent[], o: { agents?: AgentState[]; builderWallets?: string[]; epoch?: number } = {}) {
  const sorted = sortEvents(events);
  const epoch = o.epoch ?? Math.max(1, ...sorted.map((e) => e.epoch));
  return computeFleetSnapshot({ events: sorted, agents: o.agents ?? deriveAgents(sorted), epoch, builderWallets: o.builderWallets ?? [] });
}
