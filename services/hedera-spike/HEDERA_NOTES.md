# Hedera feasibility spike (2026-12-04)

Everything executed was read-only (HTTP GET, mirror-node eth_call, facilitator `/supported`). Raw evidence is in `evidence/`.
No accounts, topics, transactions or signatures were created. No `.env` was opened. Guarded scripts in `hedera/` were NOT executed
except to confirm they refuse without `CONFIRM_LIVE=yes` (`evidence/guard-refusal-run.txt`).

## 1. Verified facts

| Fact | Status | Evidence |
|---|---|---|
| Blocky402 testnet `https://api.testnet.blocky402.com/supported` live, HTTP 200, x402 v2, `exact`. Hedera entry: `network hedera:testnet`, `extra.feePayer 0.0.7162784`, `assetTransferMethods [cryptoTransfer, transferExecutor]`, executors `0.0.11141171, 0.0.11223704, 0.0.11426068, 0.0.11712913`; also lists eip155:80002 and a Solana devnet; `extensions:[bazaar]`; `signers.hedera:* = [0.0.7162784]` | VERIFIED | `evidence/supported-testnet.json` |
| Blocky402 mainnet `https://api.blocky402.com/supported`: only `hedera:mainnet`, `feePayer 0.0.10571514` (no assetTransferMethods listed), `extensions:[bazaar]` | VERIFIED | `evidence/supported-mainnet.json` |
| `/supported` does NOT enumerate assets. Assets come from `@x402/hedera` defaults: USDC testnet `0.0.429274`, mainnet `0.0.456858` (6 dec). HBAR = asset `0.0.0` (tinybars) and the client must opt in via `setSpendControls({allowedAssets})` | VERIFIED (package source + docs) | `node_modules/@x402/hedera/dist/esm/chunk-75RC5ZGL.mjs`, blocky examples |
| Other testnet facilitators: `https://x402.org/facilitator` (fee payer 0.0.9185802, hedera:testnet only, no mainnet) and Launa `https://testnet.facilitator.launa.dev` (0.0.9839454, docs only) | x402.org VERIFIED live; Launa docs-only | `evidence/supported-x402org.json` |
| Wire format v2: unpaid request -> HTTP 402 with `PAYMENT-REQUIRED` header (base64 JSON of x402Version, resource, accepts[]); client retries with `PAYMENT-SIGNATURE` header; success carries `PAYMENT-RESPONSE`. Legacy `X-PAYMENT`/`X-PAYMENT-RESPONSE` still recognised by core | VERIFIED from docs + `@x402/core` source; NOT observed from a live seller | `blocky-examples.txt`, core `dist/cjs/http/index.js` |
| Facilitator `POST /verify` and `POST /settle` body: `{x402Version:2, paymentPayload:{x402Version:2, accepted:<requirements>, payload:{transaction:"<base64 TransferTransaction>"}}, paymentRequirements:{scheme:"exact", network:"hedera:testnet", amount, payTo, maxTimeoutSeconds:300, asset, extra:{feePayer}}}`. Verify response: `isValid`, `payer`, `invalidReason`/`invalidMessage`. Settle response: `success`, `transaction`, `errorReason`/`errorMessage` | VERIFIED from docs; responses never observed live (would need a signed payment) | `blocky-examples.txt` |
| npm packages all 2.33.0 on registry: `@x402/core`, `@x402/express`, `@x402/hedera`, `@x402/fetch`. `@hashgraph/sdk` 2.81.0. POC pins `^2.18.0`. `@x402/hedera` depends on `@hiero-ledger/sdk` 2.90.1 (PrivateKey type must come from that SDK, not `@hashgraph/sdk`) | VERIFIED | `npm view`, installed |
| Reference POC `hedera-dev/x402-inference-pay-per-request-poc`: server uses `paymentMiddleware` (@x402/express) + `x402ResourceServer(HTTPFacilitatorClient).register('hedera:*', new ExactHederaScheme({}))`; client uses `wrapFetchWithPayment` + `x402Client().register(..., new ExactHederaScheme(createClientHederaSigner(id, PrivateKey.fromStringECDSA(key), {network})))`. Both accounts need USDC associated; faucet is faucet.circle.com | VERIFIED (source read) | `evidence/poc-*` |
| HCS topic create with submit key: `TopicCreateTransaction().setSubmitKey()` documented | VERIFIED (docs page) | docs.hedera.com/native/consensus/create-topic |
| HCS message limit: SDK `CHUNK_SIZE = 1024` bytes; larger messages are split (default max 20 chunks). Docs page did not state "1024 bytes" literally; value taken from SDK source | VERIFIED in SDK source | `@hashgraph/sdk/src/transaction/Transaction.js:58` |
| Mirror node REST: testnet `https://testnet.mirrornode.hedera.com/api/v1/topics/{topicId}/messages` (HTTP 200, `{"messages":[],"links":{...}}` for 0.0.1), mainnet `https://mainnet.mirrornode.hedera.com/api/v1/topics/{id}/messages` (200) and `/network/nodes` (200) | VERIFIED | live GETs |
| SaucerSwap testnet IDs (docs, then confirmed to exist via mirror `/contracts/{id}`, deleted=false): V2 Factory `0.0.1197038`, V2 SwapRouter `0.0.1414040`, V2 QuoterV2 `0.0.1390002`, NFT PositionManager `0.0.1308184`, WHBAR contract `0.0.15057`, WHBAR token `0.0.15058` | VERIFIED | `saucer-deploy.txt`, mirror |
| Tokens: `0.0.15058` WHBAR (8 dec), `0.0.5449` USDC (6 dec), `0.0.429274` USDC (6 dec, the x402 default asset) | VERIFIED | mirror `/tokens/` |

## 2. SaucerSwap liquidity verdict (testnet V2)

Source: `https://test-api.saucerswap.finance/v2/pools` (public, no key, 34 pools; `evidence/saucer-testnet-v2-pools.json`) cross-checked
on chain: mirror `eth_call` to Factory `getPool` over fee tiers 500/1500/3000/10000 (`hedera/saucerswap-quote.ts`, output `evidence/saucerswap-quote-run.txt`).

- WHBAR(0.0.15058)/USDC(0.0.5449), fee 3000: EXISTS, pool `0.0.9283328` (EVM `0x914B98992d7eD602D1f5d9084ECe8160Fc0e741a`), liquidity `125349437318`, reserves about 27,578 USDC and 8,537.9 HBAR. Other tiers: no pool.
- WHBAR/USDC(0.0.429274): NO pool at any tier. (The x402 default USDC and the SaucerSwap USDC are different tokens, so swap output cannot feed x402 directly.)
- On-chain Quoter call: 1 HBAR -> 2.017762 USDC. The API lists HBAR at about $0.047, so this pool is badly mispriced versus market. Depth is small (about 8.5k HBAR). It is fine for a demo swap, not a price oracle. Tiny trades only.
- Other WHBAR pools exist (SAUCE, KARATE, HLQT, etc.), several with 0 liquidity.
- The swap tx itself (`saucerswap-swap.ts`) is UNVERIFIED: not executed, calldata shape (multicall with refundETH, HBAR msg.value) taken from Uniswap V3 router conventions.

## 3. First testnet x402 round trip: human steps

1. Create two ECDSA testnet accounts (seller, buyer) at https://portal.hedera.com, or run `hedera/create-account.ts` with `CONFIRM_LIVE=yes`. Fund each with testnet HBAR from https://faucet.hedera.com. Buyer needs a few HBAR for fees, the facilitator pays the tx fee for x402 transfers.
2. Get testnet USDC (token 0.0.429274) for the BUYER from https://faucet.circle.com (select Hedera Testnet). Associate it first.
3. Associate token `0.0.429274` on BOTH seller and buyer (`TokenAssociateTransaction`, signed by that account). Buyer script does this itself; seller needs it done once. HBAR payments need no association.
4. Export env in the shell (never in a committed file): `CONFIRM_LIVE=yes HEDERA_OPERATOR_ID=... HEDERA_OPERATOR_KEY=...`, plus `HEDERA_PAY_TO=<seller id>` for the seller.
5. Terminal A: `node --experimental-strip-types hedera/x402-seller.ts` (seller on :4021, key not needed beyond the guard; set any operator values).
6. Check unpaid: `curl -si localhost:4021/api/x402/risk-quote` should be 402 with `PAYMENT-REQUIRED`. (Expected, not yet observed.)
7. Terminal B: `TARGET_URL=http://localhost:4021/api/x402/risk-quote node --experimental-strip-types hedera/x402-buyer.ts`. Expect 200 plus `PAYMENT-RESPONSE`; confirm the transfer on HashScan testnet and via mirror `/transactions`.
8. For HBAR instead: `ASSET=hbar` and seller price `{asset:'0.0.0', amount:'100000'}`. The x402.org facilitator may not support HBAR, use Blocky402 testnet.

Note: the POC uses x402.org for testnet, but Blocky402 testnet is live and verified, so use that.

## 4. Not verified (be explicit)

- Any live 402 emission, `/verify` or `/settle` response from Blocky402 (needs a real signed payment). Shapes come from docs and source only.
- Whether Blocky402 settles USDC `0.0.429274` end to end on testnet (docs and POC say yes; unexecuted).
- Settlement latency (spec target under 8 s) and any facilitator rate limits.
- HCS submit/create actually succeeding (SDK calls written, unexecuted); the 1024-byte figure is from SDK source, not the docs page.
- The SaucerSwap swap transaction; HashPack/mainnet liquidity; mainnet asset IDs beyond the `@x402/hedera` defaults.
- Spec items not checked: hedera-agent-kit-js (never opened); Hedera chain IDs 295/296.
- Express 5.3 (installed) vs the POC's Express 4: untested with `@x402/express`.
- Two doc paths in my first tries had moved (`docs.hedera.com/hedera/sdks-and-apis/...` now redirects to `/native/...`); the working ones are cited above.

## 5. Go / no-go (estimates, single engineer, includes debugging; unverified until round trip is run)

| Path | Verdict | Hours |
|---|---|---|
| (a) x402 seller + HCS ledger | GO. Libraries, facilitator and mirror node are verified live; only the paid round trip is unobserved. | 8 to 12 (x402 seller 4 to 6, HCS publish + mirror replay 4 to 6) |
| (b) One autonomous SaucerSwap action | GO on testnet, conditional: HBAR/USDC(0.0.5449) fee-3000 pool is real but mispriced and shallow; swap calldata is unverified. Needs the guarded swap run once to confirm. | 5 to 8 |
| (c) Most Profitable path needing outside payers | RISKY / NO-GO as a plan unless a non-team payer is arranged. Testnet funds are faucet money, so "profit" is not economically meaningful, and the spec's non-self-counterparty rule (FR-05) needs payers outside the team. Mainnet revenue needs real USDC buyers and distribution. | 10 to 16 build, plus an outreach dependency that cannot be estimated |
