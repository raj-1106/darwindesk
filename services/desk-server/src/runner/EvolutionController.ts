import { namehash } from "viem/ens";
import type { DeskDb } from "../db.ts";
import type { DeskHederaAdapter } from "../adapters/HederaAdapter.ts";
import type { DeskHookAdapter } from "../adapters/UniswapHookAdapter.ts";
import type { AgentState, IEnsAdapter, SpawnDecision } from "../shared.ts";
import { computeEpochPnl, computeFleetSnapshot } from "../shared.ts";
import { sortEvents } from "../hcs.ts";
import { requireLive } from "../guard.ts";
import { hashOf, makeEvent, recordEvent } from "../ledger.ts";

export interface EvolutionDeps {
  db: DeskDb;
  hedera: DeskHederaAdapter;
  hook: DeskHookAdapter;
  ens: IEnsAdapter;
  topicId: string;
  treasuryId: string;
  parentEns: string;
  builderWallets: readonly string[];
  /** Desk key that owns the ENS names (clears records before prune). From env only. */
  ensOwnerKey: `0x${string}`;
  spawnInitialTinybars: bigint;
  now?: () => number;
}
export interface EvolutionResult {
  dryRun: boolean;
  epoch: number;
  stateHash: string;
  plannedPrunes: string[];
  plannedSpawn: SpawnDecision | null;
  pruned: string[];
  spawned: string | null;
  failures: { agentId: string; step: string; error: string }[];
}

const PREFIX = { LIQUIDATION_GUARD: "guard", VOLATILITY_MAKER: "maker", SIGNAL_SCOUT: "scout" } as const;
const DAILY_LIMIT_MULTIPLE = 4n;

/** A dry-run WriteResult carries a zero hash: treat as failure rather than record a fake tx. */
function real<T extends { txHash: `0x${string}` }>(step: string, r: T): T {
  if ((r as any).dryRun === true) throw new Error(`${step}: adapter is in dry-run mode, nothing was broadcast`);
  return r;
}

export class EvolutionController {
  private readonly d: EvolutionDeps;
  constructor(d: EvolutionDeps) { this.d = d; }
  private now() { return (this.d.now ?? (() => Math.floor(Date.now() / 1000)))(); }

  /** Consecutive trailing epochs (up to the current one) with cost > 0 and zero revenue. */
  private billingCycles(events: ReturnType<typeof sortEvents>, agents: AgentState[], epoch: number): Record<string, number> {
    const ctx = { builderWallets: this.d.builderWallets, fleetAccounts: agents.map((a) => a.hederaAccountId) };
    const out: Record<string, number> = {};
    for (const a of agents) {
      let n = 0;
      for (let e = epoch; e >= 1; e--) {
        const p = computeEpochPnl(events, a.agentId, e, ctx);
        if (p.totalCost > 0n && p.grossRevenue === 0n) n++; else break;
      }
      out[a.agentId] = n;
    }
    return out;
  }

  async run(opts: { live: boolean }): Promise<EvolutionResult> {
    const d = this.d;
    const epoch = d.db.currentEpoch();
    const events = sortEvents(await d.hedera.fetchHcsEvents(d.topicId)); // canonical; throws (nothing done) if unreachable
    const agents = d.db.listAgents();
    const { snapshot, stateHash } = computeFleetSnapshot({
      events, agents, epoch, builderWallets: d.builderWallets, billingCycles: this.billingCycles(events, agents, epoch),
    });
    const prunes = snapshot.agents.filter((a) => a.prune);
    const result: EvolutionResult = {
      dryRun: !opts.live, epoch, stateHash, plannedPrunes: prunes.map((a) => a.agentId), plannedSpawn: snapshot.spawn,
      pruned: [], spawned: null, failures: [],
    };
    if (!opts.live) return result;
    requireLive("evolution", true);

    for (const p of prunes) {
      const agent = agents.find((a) => a.agentId === p.agentId)!;
      let step = "sweepBalance";
      try {
        const sweep = await d.hedera.sweepBalance(agent.hederaAccountId, d.treasuryId, { live: true });
        step = "hook.pruneAgent";
        const hookTx = await d.hook.pruneAgent(agent.evmAddress, { live: true });
        step = "ens.clear agent-endpoint[mcp]";
        const clear = real(step, await d.ens.setAgentRecords(agent.ensName, { "agent-endpoint[mcp]": "" }, d.ensOwnerKey));
        step = "ens.pruneSubname";
        const prune = real(step, await d.ens.pruneSubname(agent.ensName));
        step = "log EVOLUTION_PRUNE";
        d.db.setAgentStatus(agent.agentId, "PRUNED");
        await recordEvent(d, makeEvent({
          now: this.now(), epoch, agentId: agent.agentId, kind: "EVOLUTION_PRUNE", amount: p.netPnlMicroUsd,
          counterparty: d.treasuryId, txRef: hookTx,
          reasonHash: hashOf({ agentId: agent.agentId, epoch, netPnl: p.netPnlMicroUsd, sweep: sweep.txId, hookTx, ensClear: clear.txHash, ensPrune: prune.txHash }),
        }));
        result.pruned.push(agent.agentId);
      } catch (e) {
        // Fail closed: stop this agent's sales (PAUSED), never publish a PRUNE that did not fully happen.
        const cur = d.db.getAgent(agent.agentId);
        if (cur && cur.status === "ACTIVE") d.db.setAgentStatus(agent.agentId, "PAUSED");
        const f = { agentId: agent.agentId, step, error: (e as Error).message };
        result.failures.push(f);
        console.error(JSON.stringify({ evt: "evolution_prune_failed", ...f }));
      }
    }

    if (snapshot.spawn && result.pruned.length >= 1) await this.spawn(snapshot.spawn, epoch, result);
    if (result.failures.length === 0) d.db.closeEpoch(epoch, stateHash, this.now());
    return result;
  }

  private async spawn(s: SpawnDecision, epoch: number, result: EvolutionResult): Promise<void> {
    const d = this.d;
    const parent = d.db.getAgent(s.parentAgentId)!;
    const prefix = PREFIX[s.strategyType];
    let n = d.db.listAgents().filter((a) => a.agentId.startsWith(`${prefix}-`)).length + 1;
    while (d.db.getAgent(`${prefix}-${String(n).padStart(2, "0")}`)) n++;
    const childId = `${prefix}-${String(n).padStart(2, "0")}`;
    const ensName = `${childId}.${d.parentEns}`;
    let step = "hedera.createAgentAccount";
    try {
      const acct = await d.hedera.createAgentAccount(d.spawnInitialTinybars, { live: true });
      step = "ens.mintSubname";
      const mint = real(step, await d.ens.mintSubname(d.parentEns, childId, acct.evmAddress));
      step = "ens.grantRecordEditRole";
      real(step, await d.ens.grantRecordEditRole(ensName, acct.evmAddress));
      step = "hook.setAgentPolicy";
      await d.hook.setAgentPolicy(acct.evmAddress, namehash(ensName), s.maxSwapMicroUsd, s.maxSwapMicroUsd * DAILY_LIMIT_MULTIPLE, { live: true });
      step = "log EVOLUTION_SPAWN";
      d.db.addAgent({
        agentId: childId, ensName, hederaAccountId: acct.accountId, evmAddress: acct.evmAddress, strategyType: s.strategyType,
        status: "ACTIVE", maxSwapMicroUsd: s.maxSwapMicroUsd, x402QuotePriceMicroUsd: s.x402QuotePriceMicroUsd,
        survivalFloorMicroUsd: parent.survivalFloorMicroUsd, generation: s.generation,
      });
      await recordEvent(d, makeEvent({
        now: this.now(), epoch, agentId: childId, kind: "EVOLUTION_SPAWN", amount: 0n, counterparty: parent.hederaAccountId, txRef: mint.txHash,
        reasonHash: hashOf({ childId, parent: s.parentAgentId, generation: s.generation, price: s.x402QuotePriceMicroUsd, account: acct.accountId }),
      }));
      result.spawned = childId;
    } catch (e) {
      const f = { agentId: childId, step, error: (e as Error).message };
      result.failures.push(f);
      console.error(JSON.stringify({ evt: "evolution_spawn_failed", ...f }));
    }
  }
}
