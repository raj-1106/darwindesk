import { createHash } from "node:crypto";
import {
  AccountCreateTransaction, Client, ContractExecuteTransaction, ContractId, Hbar, PrivateKey,
  TopicMessageSubmitTransaction, TransferTransaction,
} from "@hashgraph/sdk";
import { decodeFunctionResult, encodeFunctionData, parseAbi } from "viem";
import type { DefiAction, HcsLedgerEvent, IHederaAdapter } from "../shared.ts";
import { serializeHcsEvent } from "../shared.ts";
import { parseHcsEvent, sortEvents } from "../hcs.ts";
import { PaymentInvalidError, UpstreamError, ConfigError, requireLive } from "../guard.ts";
import type { CallOpts } from "../guard.ts";
import { assetId, atomicToMicroUsd, microUsdToAtomic } from "../pricing.ts";
import type { X402Asset } from "../pricing.ts";

export interface X402Requirements {
  scheme: "exact"; network: string; amount: string; asset: string; payTo: string;
  maxTimeoutSeconds: number; extra: { feePayer: string };
}
export interface HcsMessage { seq: number; consensusTimestamp: string; event: HcsLedgerEvent }

/** IHederaAdapter plus the verify-before-settle split the route needs (I1 must be checked before money moves). */
export interface DeskHederaAdapter extends IHederaAdapter {
  buildRequirements(expectedMicroUsd: bigint, payTo: string): Promise<X402Requirements>;
  verifyX402(paymentHeader: string, expectedMicroUsd: bigint, payTo: string, opts?: CallOpts): Promise<{ payer: string }>;
  settleX402(paymentHeader: string, expectedMicroUsd: bigint, payTo: string, opts?: CallOpts): Promise<{ txId: string; payer: string }>;
  fetchHcsMessages(topicId: string): Promise<HcsMessage[]>;
  // Same methods as IHederaAdapter, with the per-call live flag.
  createAgentAccount(initialHbarTinybars: bigint, opts?: CallOpts): Promise<{ accountId: string; evmAddress: `0x${string}` }>;
  publishHcsEvent(topicId: string, event: HcsLedgerEvent, opts?: CallOpts): Promise<{ sequenceNumber: number; txId: string }>;
  payX402Resource(url: string, fromAccountId: string, opts?: CallOpts): Promise<{ txId: string; costMicroUsd: bigint; body: unknown }>;
  executeDefiAction(agentAccountId: string, action: DefiAction, opts?: CallOpts): Promise<{ txId: string; realizedDeltaMicroUsd: bigint }>;
  sweepBalance(fromAccountId: string, toAccountId: string, opts?: CallOpts): Promise<{ txId: string; sweptTinybars: bigint }>;
}

export interface HederaAdapterOptions {
  network: "testnet" | "mainnet";
  /** Includes /api/v1, e.g. https://testnet.mirrornode.hedera.com/api/v1 */
  mirrorUrl: string;
  facilitatorUrl?: string;
  asset: X402Asset;
  operator?: { id: string; key: string };
  /** Agent ECDSA private key (hex) for a Hedera account id; from env only. */
  agentKey?: (accountId: string) => string | undefined;
  /** One-shot key for the next createAgentAccount (generated offline, from env). */
  newAgentKey?: () => string | undefined;
  hbarPriceMicroUsd?: () => Promise<bigint>;
  maxX402PayAtomic?: bigint;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  backoffMs?: number;
  env?: Record<string, string | undefined>;
}

// SaucerSwap V2 testnet ids (HEDERA_NOTES.md section 1, verified to exist; swap calldata itself UNVERIFIED).
export const SAUCER_TESTNET = { router: "0.0.1414040", whbar: "0.0.15058", usdc: "0.0.5449", fee: 3000 } as const;
const routerAbi = parseAbi([
  "function exactInputSingle((address tokenIn,address tokenOut,uint24 fee,address recipient,uint256 deadline,uint256 amountIn,uint256 amountOutMinimum,uint160 sqrtPriceLimitX96)) payable returns (uint256)",
  "function refundETH() payable",
  "function multicall(bytes[]) payable returns (bytes[])",
]);
export const toEvm = (id: string): `0x${string}` => `0x${BigInt(id.split(".")[2]).toString(16).padStart(40, "0")}`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const b64json = (s: string): any => JSON.parse(Buffer.from(s, "base64").toString("utf8"));

export class HederaAdapter implements DeskHederaAdapter {
  private readonly o: HederaAdapterOptions;
  private feePayerCache?: string;
  constructor(o: HederaAdapterOptions) { this.o = o; }

  private get env() { return this.o.env ?? process.env; }
  private get timeoutMs() { return this.o.timeoutMs ?? 10_000; }
  private get backoffMs() { return this.o.backoffMs ?? 1_500; }
  private live(action: string, opts?: CallOpts) { requireLive(action, opts?.live, this.env); }

  /** Run `fn` with a timeout; retry exactly once after backoff on timeout/network/5xx, then UpstreamError. */
  private async withRetry<T>(what: string, fn: (signal: AbortSignal) => Promise<T>): Promise<T> {
    let last: unknown;
    for (let attempt = 0; attempt < 2; attempt++) {
      if (attempt > 0) await sleep(this.backoffMs);
      try { return await fn(AbortSignal.timeout(this.timeoutMs)); }
      catch (e) {
        if (e instanceof PaymentInvalidError || e instanceof ConfigError) throw e;
        last = e;
      }
    }
    throw new UpstreamError(`${what} failed after retry: ${(last as Error)?.message ?? last}`);
  }

  private async http(url: string, init: RequestInit & { signal: AbortSignal }): Promise<{ status: number; json: any }> {
    const res = await (this.o.fetchImpl ?? fetch)(url, init);
    if (res.status >= 500) throw new Error(`HTTP ${res.status}`);
    let json: any = null;
    try { json = await res.json(); } catch { /* non-JSON body */ }
    return { status: res.status, json };
  }

  private facilitator(): string {
    if (!this.o.facilitatorUrl) throw new ConfigError("BLOCKY402_FACILITATOR_URL is not configured");
    return this.o.facilitatorUrl.replace(/\/$/, "");
  }

  private async feePayer(): Promise<string> {
    if (this.feePayerCache) return this.feePayerCache;
    const { status, json } = await this.withRetry("facilitator /supported", (signal) =>
      this.http(`${this.facilitator()}/supported`, { signal }));
    const kind = (json?.kinds ?? []).find((k: any) => k.network === `hedera:${this.o.network}` && k.extra?.feePayer);
    if (status !== 200 || !kind) throw new UpstreamError(`facilitator does not list hedera:${this.o.network}`);
    return (this.feePayerCache = kind.extra.feePayer);
  }

  private async hbarPrice(): Promise<bigint | undefined> {
    if (this.o.asset !== "HBAR") return undefined;
    if (!this.o.hbarPriceMicroUsd) throw new ConfigError("HBAR price source not configured");
    try { return await this.o.hbarPriceMicroUsd(); } catch (e) { throw new UpstreamError(`HBAR price unavailable: ${(e as Error).message}`); }
  }

  async buildRequirements(expectedMicroUsd: bigint, payTo: string): Promise<X402Requirements> {
    const amount = microUsdToAtomic(this.o.asset, expectedMicroUsd, await this.hbarPrice());
    return {
      scheme: "exact", network: `hedera:${this.o.network}`, amount: amount.toString(),
      asset: assetId(this.o.asset, this.o.network), payTo, maxTimeoutSeconds: 300, extra: { feePayer: await this.feePayer() },
    };
  }

  /** Decodes the header and checks the client's accepted terms are no lower than our current price (2% tolerance for HBAR drift). */
  private async prepare(header: string, expectedMicroUsd: bigint, payTo: string) {
    let payload: any;
    try { payload = b64json(header); } catch { throw new PaymentInvalidError("payment header is not base64 JSON"); }
    if (payload?.x402Version !== 2 || typeof payload?.payload?.transaction !== "string") throw new PaymentInvalidError("unsupported payment payload");
    const req = await this.buildRequirements(expectedMicroUsd, payTo);
    const accepted = payload.accepted ?? {};
    let paid: bigint;
    try { paid = BigInt(accepted.amount); } catch { throw new PaymentInvalidError("accepted.amount missing"); }
    if (accepted.asset !== req.asset || accepted.payTo !== payTo || accepted.network !== req.network) throw new PaymentInvalidError("accepted terms do not match this resource");
    if (paid * 100n < BigInt(req.amount) * 98n) throw new PaymentInvalidError("amount below required price");
    const requirements = { ...req, amount: paid.toString() };
    return { requirements, body: { x402Version: 2, paymentPayload: { ...payload, accepted: requirements }, paymentRequirements: requirements } };
  }

  async verifyX402(header: string, expectedMicroUsd: bigint, payTo: string, opts?: CallOpts): Promise<{ payer: string }> {
    this.live("verifyX402", opts);
    const { body } = await this.prepare(header, expectedMicroUsd, payTo);
    const { status, json } = await this.withRetry("facilitator /verify", (signal) =>
      this.http(`${this.facilitator()}/verify`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal }));
    if (status !== 200 || json?.isValid !== true) throw new PaymentInvalidError(json?.invalidMessage ?? json?.invalidReason ?? `verify rejected (${status})`);
    return { payer: String(json.payer) };
  }

  async settleX402(header: string, expectedMicroUsd: bigint, payTo: string, opts?: CallOpts): Promise<{ txId: string; payer: string }> {
    this.live("settleX402", opts);
    const { body } = await this.prepare(header, expectedMicroUsd, payTo);
    const { status, json } = await this.withRetry("facilitator /settle", (signal) =>
      this.http(`${this.facilitator()}/settle`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal }));
    if (status !== 200 || json?.success !== true || !json?.transaction) throw new PaymentInvalidError(json?.errorMessage ?? json?.errorReason ?? `settle rejected (${status})`);
    return { txId: String(json.transaction), payer: String(json.payer ?? "") };
  }

  async verifyAndSettleX402(header: string, expectedMicroUsd: bigint, payTo: string, opts?: CallOpts) {
    await this.verifyX402(header, expectedMicroUsd, payTo, opts);
    return this.settleX402(header, expectedMicroUsd, payTo, opts);
  }

  // ---------------------------------------------------------------- SDK client

  private client(signer?: { id: string; key: string }): Client {
    const s = signer ?? this.o.operator;
    if (!s) throw new ConfigError("HEDERA_OPERATOR_ID / HEDERA_OPERATOR_KEY not configured");
    const c = this.o.network === "mainnet" ? Client.forMainnet() : Client.forTestnet();
    return c.setOperator(s.id, PrivateKey.fromStringECDSA(s.key));
  }
  private keyFor(accountId: string): string {
    const k = this.o.agentKey?.(accountId);
    if (!k) throw new ConfigError(`no key configured for agent account ${accountId}`);
    return k;
  }

  async publishHcsEvent(topicId: string, event: HcsLedgerEvent, opts?: CallOpts) {
    this.live("publishHcsEvent", opts);
    const json = serializeHcsEvent(event); // throws if invalid or > 900 bytes (I4)
    const client = this.client();
    try {
      return await this.withRetry("HCS publish", async () => {
        const tx = await new TopicMessageSubmitTransaction().setTopicId(topicId).setMessage(json).setMaxChunks(1).execute(client);
        const r = await tx.getReceipt(client);
        return { sequenceNumber: Number(r.topicSequenceNumber), txId: tx.transactionId.toString() };
      });
    } finally { client.close(); }
  }

  /** Read-only. Orders by sequence number, reassembles chunked messages, decodes base64 JSON, skips non-event messages. */
  async fetchHcsMessages(topicId: string): Promise<HcsMessage[]> {
    const origin = new URL(this.o.mirrorUrl).origin;
    let next: string | null = `${this.o.mirrorUrl.replace(/\/$/, "")}/topics/${topicId}/messages?limit=100&order=asc`;
    const raw: any[] = [];
    for (let page = 0; next && page < 1000; page++) {
      const url: string = next;
      const { status, json } = await this.withRetry("mirror node", (signal) => this.http(url, { signal }));
      if (status !== 200) throw new UpstreamError(`mirror node HTTP ${status}`);
      raw.push(...(json.messages ?? []));
      next = json.links?.next ? origin + json.links.next : null;
    }
    raw.sort((a, b) => a.sequence_number - b.sequence_number);
    const chunks = new Map<string, any[]>();
    const whole: { seq: number; ts: string; text: string }[] = [];
    for (const m of raw) {
      const text = Buffer.from(m.message, "base64");
      if (!m.chunk_info || m.chunk_info.total <= 1) { whole.push({ seq: m.sequence_number, ts: m.consensus_timestamp, text: text.toString("utf8") }); continue; }
      const id = JSON.stringify(m.chunk_info.initial_transaction_id);
      const parts = chunks.get(id) ?? [];
      parts[m.chunk_info.number - 1] = { m, text };
      chunks.set(id, parts);
      if (parts.filter(Boolean).length === m.chunk_info.total) {
        whole.push({ seq: m.sequence_number, ts: m.consensus_timestamp, text: Buffer.concat(parts.map((p) => p.text)).toString("utf8") });
      }
    }
    whole.sort((a, b) => a.seq - b.seq);
    const out: HcsMessage[] = [];
    for (const w of whole) {
      try {
        const ev = parseHcsEvent(JSON.parse(w.text));
        if (ev) out.push({ seq: w.seq, consensusTimestamp: w.ts, event: ev });
      } catch { /* not JSON */ }
    }
    return out;
  }

  async fetchHcsEvents(topicId: string): Promise<HcsLedgerEvent[]> {
    return sortEvents((await this.fetchHcsMessages(topicId)).map((m) => m.event));
  }

  // ---------------------------------------------------------------- live-only paths below (never run by tests)

  async createAgentAccount(initialHbarTinybars: bigint, opts?: CallOpts) {
    this.live("createAgentAccount", opts);
    const keyHex = this.o.newAgentKey?.();
    if (!keyHex) throw new ConfigError("HEDERA_NEW_KEY not set: generate an ECDSA key offline and keep it yourself");
    const key = PrivateKey.fromStringECDSA(keyHex);
    const client = this.client();
    try {
      const r = await (await new AccountCreateTransaction().setKeyWithoutAlias(key.publicKey)
        .setInitialBalance(Hbar.fromTinybars(initialHbarTinybars.toString())).execute(client)).getReceipt(client);
      return { accountId: r.accountId!.toString(), evmAddress: `0x${key.publicKey.toEvmAddress()}` as `0x${string}` };
    } finally { client.close(); }
  }

  async sweepBalance(fromAccountId: string, toAccountId: string, opts?: CallOpts) {
    this.live("sweepBalance", opts);
    const { status, json } = await this.withRetry("mirror balance", (signal) =>
      this.http(`${this.o.mirrorUrl.replace(/\/$/, "")}/accounts/${fromAccountId}`, { signal }));
    if (status !== 200) throw new UpstreamError(`mirror account lookup HTTP ${status}`);
    const balance = BigInt(json.balance.balance);
    if (balance === 0n) return { txId: "", sweptTinybars: 0n }; // empty string = nothing sent
    const client = this.client(); // operator pays the fee; the agent only signs the debit
    try {
      const tx = await new TransferTransaction()
        .addHbarTransfer(fromAccountId, Hbar.fromTinybars(balance.toString()).negated())
        .addHbarTransfer(toAccountId, Hbar.fromTinybars(balance.toString()))
        .freezeWith(client).sign(PrivateKey.fromStringECDSA(this.keyFor(fromAccountId)));
      const resp = await tx.execute(client);
      await resp.getReceipt(client);
      return { txId: resp.transactionId.toString(), sweptTinybars: balance };
    } finally { client.close(); }
  }

  /** kind SWAP_HBAR_USDC, params {amountInTinybars, minOutMicroUsdc}. UNVERIFIED on chain (see HEDERA_NOTES.md section 2). */
  async executeDefiAction(agentAccountId: string, action: DefiAction, opts?: CallOpts) {
    this.live("executeDefiAction", opts);
    if (action.kind !== "SWAP_HBAR_USDC") throw new Error(`unsupported DeFi action ${action.kind}`);
    if (this.o.network !== "testnet") throw new ConfigError("SaucerSwap ids are only configured for testnet");
    const amountIn = BigInt(action.params.amountInTinybars);
    const minOut = BigInt(action.params.minOutMicroUsdc);
    if (minOut <= 0n) throw new Error("minOutMicroUsdc must be > 0");
    const price = await this.hbarPrice();
    const swap = encodeFunctionData({ abi: routerAbi, functionName: "exactInputSingle", args: [{
      tokenIn: toEvm(SAUCER_TESTNET.whbar), tokenOut: toEvm(SAUCER_TESTNET.usdc), fee: SAUCER_TESTNET.fee,
      recipient: toEvm(agentAccountId), deadline: BigInt(Math.floor(Date.now() / 1000) + 300),
      amountIn, amountOutMinimum: minOut, sqrtPriceLimitX96: 0n }] });
    const data = encodeFunctionData({ abi: routerAbi, functionName: "multicall", args: [[swap, encodeFunctionData({ abi: routerAbi, functionName: "refundETH" })]] });
    const client = this.client({ id: agentAccountId, key: this.keyFor(agentAccountId) });
    try {
      const resp = await new ContractExecuteTransaction().setContractId(ContractId.fromString(SAUCER_TESTNET.router)).setGas(400_000)
        .setPayableAmount(Hbar.fromTinybars(amountIn.toString())).setFunctionParameters(Buffer.from(data.slice(2), "hex")).execute(client);
      const rec = await resp.getRecord(client);
      const results = decodeFunctionResult({ abi: routerAbi, functionName: "multicall", data: `0x${Buffer.from(rec.contractFunctionResult!.bytes).toString("hex")}` });
      const out = BigInt(results[0].slice(0, 66)); // first return value = exactInputSingle amountOut (uint256)
      const inValue = atomicToMicroUsd("HBAR", amountIn, price ?? (await this.o.hbarPriceMicroUsd?.()));
      return { txId: resp.transactionId.toString(), realizedDeltaMicroUsd: out - inValue }; // USDC has 6 decimals = micro-USD
    } finally { client.close(); }
  }

  /** Pays a 402 resource from the agent account via @x402/fetch. Amount is taken from the signed payment actually sent. */
  async payX402Resource(url: string, fromAccountId: string, opts?: CallOpts) {
    this.live("payX402Resource", opts);
    const { wrapFetchWithPayment, x402Client } = await import("@x402/fetch");
    const { ExactHederaScheme } = await import("@x402/hedera/exact/client");
    const { createClientHederaSigner } = await import("@x402/hedera");
    const { PrivateKey: HieroKey } = await import("@hiero-ledger/sdk");
    const network = `hedera:${this.o.network}` as const;
    const signer = createClientHederaSigner(fromAccountId, HieroKey.fromStringECDSA(this.keyFor(fromAccountId)), { network });
    const client = new x402Client().register("hedera:*", new ExactHederaScheme(signer));
    if (this.o.asset === "HBAR") {
      client.setSpendControls({ allowedAssets: [{ network, asset: "0.0.0", maxAmountPerPayment: (this.o.maxX402PayAtomic ?? 10_000_000n).toString() }] });
    }
    let sent: any;
    const capture: typeof fetch = async (input, init) => {
      const h = new Headers(init?.headers).get("PAYMENT-SIGNATURE");
      if (h) sent = b64json(h);
      return (this.o.fetchImpl ?? fetch)(input, init);
    };
    const res = await wrapFetchWithPayment(capture, client)(url);
    if (!res.ok) throw new UpstreamError(`inference resource HTTP ${res.status}`);
    const receipt = res.headers.get("PAYMENT-RESPONSE");
    if (!sent || !receipt) throw new UpstreamError("inference resource did not take a payment");
    const txId = b64json(receipt).transaction as string;
    const cost = atomicToMicroUsd(this.o.asset, BigInt(sent.accepted.amount), await this.hbarPrice());
    return { txId, costMicroUsd: cost, body: await res.json() };
  }
}

export const sha256Header = (h: string): string => createHash("sha256").update(h, "utf8").digest("hex");
