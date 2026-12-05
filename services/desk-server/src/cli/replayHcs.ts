// Read-only: fetches the HCS topic from a mirror node, recomputes the fleet snapshot, prints the table and SHA-256 (BR-4).
// Usage: node src/cli/replayHcs.ts --topic 0.0.123 [--mirror https://testnet.mirrornode.hedera.com/api/v1] [--epoch N] [--builders a,b]
import { parseArgs } from "node:util";
import { HederaAdapter } from "../adapters/HederaAdapter.ts";
import { replay } from "../runner/replay.ts";

const { values } = parseArgs({ options: {
  topic: { type: "string" }, mirror: { type: "string" }, epoch: { type: "string" }, builders: { type: "string" },
} });
if (!values.topic || !/^0\.0\.\d+$/.test(values.topic)) {
  console.error("usage: node src/cli/replayHcs.ts --topic 0.0.<id> [--mirror <url>] [--epoch N] [--builders a,b]");
  process.exit(2);
}
const mirrorUrl = values.mirror ?? process.env.HEDERA_MIRROR_URL ?? "https://testnet.mirrornode.hedera.com/api/v1";
const hedera = new HederaAdapter({ network: "testnet", mirrorUrl, asset: "HBAR" }); // only the read path is used
const events = await hedera.fetchHcsEvents(values.topic);
const { snapshot, canonicalJson, stateHash } = replay(events, {
  epoch: values.epoch ? Number(values.epoch) : undefined,
  builderWallets: (values.builders ?? process.env.BUILDER_WALLETS ?? "").split(",").map((s) => s.trim()).filter(Boolean),
});
console.log(`topic ${values.topic}: ${events.length} events, epoch ${snapshot.epoch}`);
console.table(snapshot.agents.map((a) => ({
  agent: a.agentId, status: a.status, revenue: a.grossRevenueMicroUsd.toString(), cost: a.totalCostMicroUsd.toString(),
  net: a.netPnlMicroUsd.toString(), marginBps: a.marginBps.toString(), nextPrice: a.nextPriceMicroUsd.toString(), prune: a.prune,
})));
console.log("totals", JSON.stringify(snapshot.totals, (_k, v) => (typeof v === "bigint" ? v.toString() : v)));
console.log("stateHash", stateHash);
console.log("canonical bytes", Buffer.byteLength(canonicalJson, "utf8"));
