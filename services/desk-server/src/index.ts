import { mkdirSync, readFileSync, existsSync } from "node:fs";
import { dirname } from "node:path";
import { createPublicClient, createWalletClient, http } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { sepolia } from "viem/chains";
import { z } from "zod";
import { loadDeskConfig } from "./config.ts";
import { ConfigError } from "./guard.ts";
import { DeskDb } from "./db.ts";
import { createApp } from "./app.ts";
import { HederaAdapter } from "./adapters/HederaAdapter.ts";
import { UniswapHookAdapter } from "./adapters/UniswapHookAdapter.ts";
import type { DeskHookAdapter } from "./adapters/UniswapHookAdapter.ts";
import { EnsV2Adapter } from "./adapters/EnsV2Adapter.ts";
import { RiskDecisionEngine, SaucerSwapMirrorPriceFeed } from "./runner/RiskDecisionEngine.ts";
import { EvolutionController } from "./runner/EvolutionController.ts";
import type { AgentState } from "./shared.ts";

const seedSchema = z.array(z.object({
  agentId: z.string().regex(/^[a-z0-9-]{1,16}$/), ensName: z.string(), hederaAccountId: z.string().regex(/^0\.0\.\d+$/),
  evmAddress: z.string().regex(/^0x[0-9a-fA-F]{40}$/), strategyType: z.enum(["LIQUIDATION_GUARD", "VOLATILITY_MAKER", "SIGNAL_SCOUT"]),
  maxSwapMicroUsd: z.string().default("50000000"), x402QuotePriceMicroUsd: z.string().default("20000"),
  survivalFloorMicroUsd: z.string().default("-500000"), generation: z.number().int().default(1),
}));

function main() {
  let cfg;
  try { cfg = loadDeskConfig(); } catch (e) {
    if (e instanceof ConfigError) { console.error(e.message); process.exit(1); }
    throw e;
  }
  const { base, opt, live } = cfg;
  if (opt.DB_PATH !== ":memory:") mkdirSync(dirname(opt.DB_PATH), { recursive: true });
  const db = new DeskDb(opt.DB_PATH);
  if (existsSync(opt.AGENTS_FILE)) {
    for (const s of seedSchema.parse(JSON.parse(readFileSync(opt.AGENTS_FILE, "utf8")))) {
      db.addAgent({ ...s, evmAddress: s.evmAddress as `0x${string}`, status: "ACTIVE", maxSwapMicroUsd: BigInt(s.maxSwapMicroUsd),
        x402QuotePriceMicroUsd: BigInt(s.x402QuotePriceMicroUsd), survivalFloorMicroUsd: BigInt(s.survivalFloorMicroUsd) } satisfies AgentState);
    }
  }

  const agentKeys: Record<string, string> = live ? JSON.parse(live.AGENT_KEYS) : {};
  const keyOfAccount = (id: string) => { const a = db.listAgents().find((x) => x.hederaAccountId === id); return a ? agentKeys[a.agentId] : undefined; };
  const feed = new SaucerSwapMirrorPriceFeed({ mirrorUrl: base.HEDERA_MIRROR_URL, network: base.HEDERA_NETWORK });
  const engine = new RiskDecisionEngine(feed);
  const hedera = new HederaAdapter({
    network: base.HEDERA_NETWORK, mirrorUrl: base.HEDERA_MIRROR_URL, facilitatorUrl: live?.BLOCKY402_FACILITATOR_URL, asset: base.X402_ASSET,
    operator: live ? { id: live.HEDERA_OPERATOR_ID, key: live.HEDERA_OPERATOR_KEY } : undefined,
    agentKey: keyOfAccount, newAgentKey: () => opt.HEDERA_NEW_KEY,
    hbarPriceMicroUsd: async () => (await feed.getQuote("HBAR-USDC")).priceMicroUsd,
  });

  const publicClient = createPublicClient({ chain: sepolia, transport: http(base.EVM_RPC_URL) });
  const desk = live ? privateKeyToAccount(live.DESK_PRIVATE_KEY as `0x${string}`) : undefined;
  const wallet = (account: ReturnType<typeof privateKeyToAccount>) => createWalletClient({ account, chain: sepolia, transport: http(base.EVM_RPC_URL) });
  const ens = new EnsV2Adapter({
    publicClient: publicClient as any, walletClient: desk ? wallet(desk) : undefined, account: desk?.address,
    walletClientFor: (a) => wallet(a as any),
    addresses: { universalResolver: base.ENS_UNIVERSAL_RESOLVER as `0x${string}`, entryPoint: base.ENS_ENTRY_POINT as `0x${string}`,
      resolver: (opt.ENS_PERMISSIONED_RESOLVER ?? base.ENS_PUBLIC_RESOLVER) as `0x${string}` },
    resolverKind: opt.ENS_PERMISSIONED_RESOLVER ? "permissioned" : "public",
    dryRun: !cfg.liveMode, sendTransactions: cfg.liveMode,
  });
  const hook: DeskHookAdapter = live
    ? new UniswapHookAdapter({
      publicClient: publicClient as any, hook: live.AGENT_GUARD_HOOK_ADDRESS as `0x${string}`, router: live.HOOK_TRUSTED_ROUTER as `0x${string}`,
      poolKey: { currency0: live.POOL_CURRENCY0 as `0x${string}`, currency1: live.POOL_CURRENCY1 as `0x${string}`, fee: live.POOL_FEE, tickSpacing: live.POOL_TICK_SPACING, hooks: live.AGENT_GUARD_HOOK_ADDRESS as `0x${string}` },
      ownerWallet: wallet(desk!) as any,
      agentAccount: (addr) => { const a = db.listAgents().find((x) => x.evmAddress.toLowerCase() === addr.toLowerCase()); const k = a && agentKeys[a.agentId]; return k ? privateKeyToAccount(k as `0x${string}`) : undefined; },
      walletClientFor: (a) => wallet(a as any) as any,
    })
    : (() => { const off = async () => { throw new ConfigError("hook adapter unavailable in DEMO_READONLY mode"); }; return { setAgentPolicy: off, pruneAgent: off, executeGuardedSwap: off } as DeskHookAdapter; })();

  const evolution = new EvolutionController({
    db, hedera, hook, ens, topicId: base.HEDERA_HCS_TOPIC_ID, treasuryId: live?.HEDERA_TREASURY_ID ?? "", parentEns: base.ENS_PARENT_NAME,
    builderWallets: base.BUILDER_WALLETS, ensOwnerKey: (live?.DESK_PRIVATE_KEY ?? "0x") as `0x${string}`, spawnInitialTinybars: opt.SPAWN_INITIAL_TINYBARS,
  });
  const app = createApp({
    corsOrigin: opt.CORS_ORIGIN,
    fleet: { db, hedera, hook, ens, engine, evolution, topicId: base.HEDERA_HCS_TOPIC_ID, network: base.HEDERA_NETWORK, parentEns: base.ENS_PARENT_NAME,
      builderWallets: base.BUILDER_WALLETS, adminKey: live?.ADMIN_API_KEY, live: cfg.liveMode, demoReadonly: cfg.demoReadonly,
      evmExplorer: opt.EVM_EXPLORER, evmNetwork: opt.EVM_NETWORK },
    x402: { db, hedera, engine, topicId: base.HEDERA_HCS_TOPIC_ID, network: base.HEDERA_NETWORK, asset: base.X402_ASSET,
      builderWallets: base.BUILDER_WALLETS, live: cfg.liveMode, inferenceUrl: opt.INFERENCE_X402_URL },
  });
  app.listen(base.PORT, () => console.log(`desk-server on :${base.PORT} network=${base.HEDERA_NETWORK} asset=${base.X402_ASSET} live=${cfg.liveMode} readonly=${cfg.demoReadonly}`));
}

if (import.meta.main) main();
