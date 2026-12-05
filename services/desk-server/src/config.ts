import { z } from "zod";
import { loadConfig } from "./shared.ts";
import type { Config } from "./shared.ts";
import { ConfigError } from "./guard.ts";

const hex32 = z.string().regex(/^0x[0-9a-fA-F]{64}$/, "expected 0x + 64 hex chars");
const address = z.string().regex(/^0x[0-9a-fA-F]{40}$/);
const hederaId = z.string().regex(/^0\.0\.\d+$/);

// Secrets are read from the environment only and are never logged.
const liveSchema = z.object({
  ADMIN_API_KEY: z.string().min(16, "min 16 chars"),
  HEDERA_OPERATOR_ID: hederaId,
  HEDERA_OPERATOR_KEY: z.string().min(32),
  HEDERA_TREASURY_ID: hederaId,
  BLOCKY402_FACILITATOR_URL: z.string().url(),
  DESK_PRIVATE_KEY: hex32,
  AGENT_GUARD_HOOK_ADDRESS: address,
  HOOK_TRUSTED_ROUTER: address,
  POOL_CURRENCY0: address,
  POOL_CURRENCY1: address,
  POOL_FEE: z.coerce.number().int().default(3000),
  POOL_TICK_SPACING: z.coerce.number().int().default(60),
  AGENT_KEYS: z.string().min(2, 'JSON object {"<agentId>":"0x<ecdsa key>"}'),
});

const optionalSchema = z.object({
  LIVE_MODE: z.string().optional(),
  DEMO_READONLY: z.string().optional(),
  CORS_ORIGIN: z.string().optional(),
  DB_PATH: z.string().default("./data/darwindesk.sqlite"),
  AGENTS_FILE: z.string().default("./agents.json"),
  EVM_EXPLORER: z.string().url().default("https://sepolia.etherscan.io"),
  EVM_NETWORK: z.string().default("sepolia"),
  ENS_PERMISSIONED_RESOLVER: address.optional(),
  INFERENCE_X402_URL: z.string().url().optional(),
  HEDERA_NEW_KEY: z.string().optional(),
  SPAWN_INITIAL_TINYBARS: z.coerce.bigint().default(500_000_000n),
});

export type LiveConfig = z.infer<typeof liveSchema>;
export interface DeskConfig {
  base: Config;
  opt: z.infer<typeof optionalSchema>;
  /** Present unless DEMO_READONLY=yes. */
  live: LiveConfig | null;
  demoReadonly: boolean;
  liveMode: boolean;
}

function problems(e: { issues: { path: (string | number)[]; message: string }[] }): string {
  return e.issues.map((i) => `  - ${i.path.join(".")}: ${i.message}`).join("\n");
}

/** Throws ConfigError with a readable list when required config is missing. DEMO_READONLY=yes skips signing/payment config. */
export function loadDeskConfig(env: Record<string, string | undefined> = process.env): DeskConfig {
  const demoReadonly = env.DEMO_READONLY === "yes";
  const msgs: string[] = [];
  let base: Config | undefined;
  try { base = loadConfig(env); } catch (e: any) { if (e?.name === "ZodError") msgs.push(`base config:\n${problems(e)}`); else throw e; } // shared package has its own zod copy
  const opt = optionalSchema.safeParse(env);
  if (!opt.success) msgs.push(`optional config:\n${problems(opt.error)}`);
  let live: LiveConfig | null = null;
  if (!demoReadonly) {
    const l = liveSchema.safeParse(env);
    if (!l.success) msgs.push(`live config (set DEMO_READONLY=yes to serve read-only without these):\n${problems(l.error)}`);
    else live = l.data;
  }
  if (msgs.length > 0 || !base || !opt.success) throw new ConfigError(`refusing to start, invalid configuration:\n${msgs.join("\n")}`);
  return { base, opt: opt.data, live, demoReadonly, liveMode: env.LIVE_MODE === "yes" && !demoReadonly };
}
