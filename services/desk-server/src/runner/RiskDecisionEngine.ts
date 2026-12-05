import { decodeFunctionResult, encodeFunctionData, parseAbi } from "viem";
import { canonicalJson, sha256Hex } from "../shared.ts";
import { UpstreamError } from "../guard.ts";
import { SAUCER_TESTNET, toEvm } from "../adapters/HederaAdapter.ts";

export interface PriceQuote {
  pair: string;
  source: string;
  /** micro-USD per 1 whole base unit (1 HBAR). */
  priceMicroUsd: bigint;
  /** Price impact in bps of a probe trade versus a 1-unit trade. */
  probeImpactBps: bigint;
  asOf: number;
}
/** Swap-in point for another feed. */
export interface PriceFeed { getQuote(pair: string): Promise<PriceQuote> }

const quoterAbi = parseAbi([
  "function quoteExactInputSingle((address tokenIn,address tokenOut,uint256 amountIn,uint24 fee,uint160 sqrtPriceLimitX96)) returns (uint256 amountOut,uint160 sqrtPriceX96After,uint32 initializedTicksCrossed,uint256 gasEstimate)",
]);
const QUOTER_TESTNET = "0.0.1390002";
const PROBE_HBAR = 1000n;
const TINYBARS = 100_000_000n;

/** Read-only: SaucerSwap V2 QuoterV2 via mirror-node eth_call (the path verified in hedera-spike/saucerswap-quote.ts). Testnet only. */
export class SaucerSwapMirrorPriceFeed implements PriceFeed {
  private readonly mirrorUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  constructor(o: { mirrorUrl: string; network: "testnet" | "mainnet"; fetchImpl?: typeof fetch; now?: () => number }) {
    if (o.network !== "testnet") throw new Error("SaucerSwap price feed is only configured for testnet (mainnet ids unverified)");
    this.mirrorUrl = o.mirrorUrl.replace(/\/$/, "");
    this.fetchImpl = o.fetchImpl ?? fetch;
    this.now = o.now ?? (() => Math.floor(Date.now() / 1000));
  }
  private async quote(amountIn: bigint): Promise<bigint> {
    const data = encodeFunctionData({ abi: quoterAbi, functionName: "quoteExactInputSingle", args: [{
      tokenIn: toEvm(SAUCER_TESTNET.whbar), tokenOut: toEvm(SAUCER_TESTNET.usdc), amountIn, fee: SAUCER_TESTNET.fee, sqrtPriceLimitX96: 0n }] });
    let j: any;
    try {
      const res = await this.fetchImpl(`${this.mirrorUrl}/contracts/call`, {
        method: "POST", headers: { "content-type": "application/json" }, signal: AbortSignal.timeout(10_000),
        body: JSON.stringify({ block: "latest", to: toEvm(QUOTER_TESTNET), data, gas: 15_000_000 }),
      });
      j = await res.json();
      if (!res.ok || !j.result) throw new Error(`HTTP ${res.status}`);
    } catch (e) { throw new UpstreamError(`price feed: ${(e as Error).message}`); }
    return decodeFunctionResult({ abi: quoterAbi, functionName: "quoteExactInputSingle", data: j.result })[0];
  }
  async getQuote(pair: string): Promise<PriceQuote> {
    if (pair !== "HBAR-USDC") throw new Error(`unsupported pair ${pair}`);
    const one = await this.quote(TINYBARS);
    const probe = await this.quote(TINYBARS * PROBE_HBAR);
    if (one === 0n) throw new UpstreamError("price feed: zero quote");
    const ideal = one * PROBE_HBAR;
    const impact = probe >= ideal ? 0n : ((ideal - probe) * 10_000n) / ideal;
    return { pair, source: "saucerswap-v2-testnet-quoter", priceMicroUsd: one, probeImpactBps: impact, asOf: this.now() };
  }
}

export type LiquidationRisk = "LOW" | "MEDIUM" | "HIGH";
export interface RiskDecision {
  pair: string;
  riskScore: number;
  recommendedMaxSlippageBps: number;
  liquidationRisk: LiquidationRisk;
  confidenceBps: number;
  rationale: { rule: string; input: string; effect: string }[];
  inputs: { source: string; priceMicroUsd: string; probeImpactBps: string; asOf: number };
  reasonHash: `0x${string}`;
}

const clamp = (v: bigint, lo: bigint, hi: bigint) => (v < lo ? lo : v > hi ? hi : v);

/** Pure, deterministic, integer-only rule set. */
export function evaluate(q: PriceQuote): RiskDecision {
  const impact = q.probeImpactBps;
  const riskScore = clamp(impact / 20n, 0n, 100n);
  const slippage = clamp(impact * 2n + 30n, 30n, 500n);
  const risk: LiquidationRisk = riskScore < 30n ? "LOW" : riskScore < 60n ? "MEDIUM" : "HIGH";
  const confidence = q.priceMicroUsd > 0n ? 8_000n : 0n;
  const rationale = [
    { rule: "riskScore = min(100, probeImpactBps / 20)", input: `probeImpactBps=${impact}`, effect: `riskScore=${riskScore}` },
    { rule: "slippageBps = clamp(2 * probeImpactBps + 30, 30, 500)", input: `probeImpactBps=${impact}`, effect: `slippageBps=${slippage}` },
    { rule: "liquidationRisk: <30 LOW, <60 MEDIUM, else HIGH", input: `riskScore=${riskScore}`, effect: risk },
  ];
  const inputs = { source: q.source, priceMicroUsd: q.priceMicroUsd.toString(), probeImpactBps: impact.toString(), asOf: q.asOf };
  const body = { pair: q.pair, riskScore: Number(riskScore), recommendedMaxSlippageBps: Number(slippage), liquidationRisk: risk, confidenceBps: Number(confidence), rationale, inputs };
  return { ...body, reasonHash: `0x${sha256Hex(canonicalJson(body))}` };
}

export class RiskDecisionEngine {
  private readonly feed: PriceFeed;
  constructor(feed: PriceFeed) { this.feed = feed; }
  async decide(pair: string): Promise<RiskDecision> { return evaluate(await this.feed.getQuote(pair)); }
}
