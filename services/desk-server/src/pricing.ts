export type X402Asset = "HBAR" | "USDC";
export const HBAR_ASSET_ID = "0.0.0";
export const USDC_ASSET_ID = { testnet: "0.0.429274", mainnet: "0.0.456858" } as const;
const TINYBARS = 100_000_000n;

export function assetId(asset: X402Asset, network: "testnet" | "mainnet"): string {
  return asset === "HBAR" ? HBAR_ASSET_ID : USDC_ASSET_ID[network];
}

/** micro-USD -> atomic asset units. HBAR rounds UP so the seller is never underpaid. hbarPriceMicroUsd = micro-USD per 1 HBAR. */
export function microUsdToAtomic(asset: X402Asset, micro: bigint, hbarPriceMicroUsd?: bigint): bigint {
  if (asset === "USDC") return micro;
  if (!hbarPriceMicroUsd || hbarPriceMicroUsd <= 0n) throw new Error("HBAR price required");
  return (micro * TINYBARS + hbarPriceMicroUsd - 1n) / hbarPriceMicroUsd;
}

/** atomic asset units -> micro-USD, truncating toward zero (spec 5). */
export function atomicToMicroUsd(asset: X402Asset, atomic: bigint, hbarPriceMicroUsd?: bigint): bigint {
  if (asset === "USDC") return atomic;
  if (!hbarPriceMicroUsd || hbarPriceMicroUsd <= 0n) throw new Error("HBAR price required");
  return (atomic * hbarPriceMicroUsd) / TINYBARS;
}
