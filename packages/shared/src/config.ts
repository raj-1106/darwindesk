import { z } from "zod";

const address = z.string().regex(/^0x[0-9a-fA-F]{40}$/, "expected 20-byte hex address");
const csv = z.string().transform((s) => s.split(",").map((x) => x.trim()).filter((x) => x.length > 0));

export const ensConfigSchema = z.object({
  EVM_RPC_URL: z.string().url(),
  ENS_PARENT_NAME: z.string().min(1).default("darwindesk.eth"),
  ENS_ETH_REGISTRAR: address,
  ENS_ROOT_REGISTRY: address,
  ENS_UNIVERSAL_RESOLVER: address,
  ENS_PUBLIC_RESOLVER: address,
  ENS_ENTRY_POINT: address,
  ENS_PAYMENT_TOKEN: address.optional(),
  ENS_KNOWN_NAME: z.string().min(1).optional(),
});

export const configSchema = ensConfigSchema.extend({
  HEDERA_NETWORK: z.enum(["testnet", "mainnet"]).default("testnet"),
  HEDERA_HCS_TOPIC_ID: z.string().regex(/^0\.0\.\d+$/),
  HEDERA_MIRROR_URL: z.string().url(),
  X402_ASSET: z.enum(["HBAR", "USDC"]).default("HBAR"),
  BUILDER_WALLETS: csv.default(""),
  UNISWAP_V4_POOL_MANAGER: address,
  AGENT_GUARD_HOOK_ADDRESS: address.optional(),
  PORT: z.coerce.number().int().positive().default(4020),
});

export type EnsConfig = z.infer<typeof ensConfigSchema>;
export type Config = z.infer<typeof configSchema>;

export function loadEnsConfig(env: Record<string, string | undefined> = process.env): EnsConfig {
  return ensConfigSchema.parse(env);
}

export function loadConfig(env: Record<string, string | undefined> = process.env): Config {
  return configSchema.parse(env);
}
