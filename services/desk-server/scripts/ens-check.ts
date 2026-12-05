// READ-ONLY ENSv2 Sepolia check. Sends no transactions. Config comes from process.env only.
import { createPublicClient, http, zeroAddress } from "viem";
import { formatAbiItem } from "viem/utils";
import { sepolia } from "viem/chains";
import { loadEnsConfig } from "../../../packages/shared/src/config.ts";
import { registrarAbi, registryAbi, resolverAbi, universalResolverAbi } from "../src/adapters/EnsV2Adapter.ts";

const cfg = loadEnsConfig();
const client = createPublicClient({ chain: sepolia, transport: http(cfg.EVM_RPC_URL) });
const label = cfg.ENS_PARENT_NAME.replace(/\.eth$/, "");
const YEAR = 365n * 24n * 3600n;

async function step<T>(name: string, fn: () => Promise<T>): Promise<void> {
  try {
    console.log(`[ok]   ${name}:`, await fn());
  } catch (e) {
    console.log(`[FAIL] ${name}:`, (e as Error).message.split("\n")[0]);
  }
}

console.log("chainId", await client.getChainId());
for (const [k, v] of Object.entries(cfg)) {
  if (/^0x[0-9a-fA-F]{40}$/.test(String(v))) {
    const code = await client.getCode({ address: v as `0x${string}` });
    console.log(`${k} ${v} code=${code && code !== "0x" ? `${(code.length - 2) / 2} bytes` : "NONE"}`);
  }
}

await step(`ETHRegistrar.isAvailable("${label}")`, () =>
  client.readContract({ address: cfg.ENS_ETH_REGISTRAR as `0x${string}`, abi: registrarAbi, functionName: "isAvailable", args: [label] }));
await step("ETHRegistrar.getRegisterPrice (1 year)", async () => {
  if (!cfg.ENS_PAYMENT_TOKEN) return "skipped: set ENS_PAYMENT_TOKEN";
  const [base, premium] = await client.readContract({
    address: cfg.ENS_ETH_REGISTRAR as `0x${string}`, abi: registrarAbi, functionName: "getRegisterPrice",
    args: [label, YEAR, cfg.ENS_PAYMENT_TOKEN as `0x${string}`],
  });
  return { base: base.toString(), premium: premium.toString() };
});
await step(`UniversalResolverV2.findExactRegistry("${cfg.ENS_PARENT_NAME}")`, async () => {
  const { packetToBytes } = await import("viem/ens");
  const { toHex } = await import("viem");
  const r = await client.readContract({
    address: cfg.ENS_UNIVERSAL_RESOLVER as `0x${string}`, abi: universalResolverAbi,
    functionName: "findExactRegistry", args: [toHex(packetToBytes(cfg.ENS_PARENT_NAME))],
  });
  return r === zeroAddress ? "0x0 (name not registered / no subregistry)" : r;
});
await step("getEnsText via entry point", async () => {
  if (!cfg.ENS_KNOWN_NAME) return "skipped: set ENS_KNOWN_NAME";
  const universalResolverAddress = cfg.ENS_ENTRY_POINT as `0x${string}`;
  return {
    name: cfg.ENS_KNOWN_NAME,
    addr: await client.getEnsAddress({ name: cfg.ENS_KNOWN_NAME, universalResolverAddress }),
    description: await client.getEnsText({ name: cfg.ENS_KNOWN_NAME, key: "description", universalResolverAddress }),
  };
});

console.log("\nABI facts used by EnsV2Adapter (verified against ensdomains/contracts-v2 main source):");
for (const abi of [registrarAbi, registryAbi, universalResolverAbi, resolverAbi]) {
  for (const item of abi) console.log("  " + formatAbiItem(item));
}
