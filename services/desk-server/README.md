# DarwinDesk desk-server

Express 5 service (Node 24, erasable TypeScript, `node:sqlite`, no native binaries). HCS is canonical; SQLite is a cache.
Express 5 was kept because the x402 402/verify/settle flow is hand-written against the verified Blocky402 wire format (no `@x402/express` middleware is used). `@x402/fetch` + `@x402/hedera` are used only for the outbound `payX402Resource`.

## Run

```bash
npm install
npm test                                   # node --test, no network, no chain
cp agents.example.json agents.json         # edit with your real agents (seeded insert-if-absent, never overwrites PRUNED)
DEMO_READONLY=yes node src/index.ts        # read-only, needs only the base config (see .env.example)
node src/index.ts                          # full mode: refuses to start unless all live config is present
node src/cli/replayHcs.ts --topic 0.0.<id> # read-only replay: table + SHA-256
```

## Endpoints

| Route | Auth | Notes |
|---|---|---|
| GET /api/health | none | network, topic, active agents |
| GET /api/fleet | none | epoch, stateHash, agents, totals (cache refreshed from mirror node, `stale` flag if mirror is down) |
| GET /api/ledger?limit= | none | recent events, HashScan/Etherscan links, network badge |
| GET /api/ens/resolve/:ensName | none | live via EnsV2Adapter; only names under ENS_PARENT_NAME. Returns profile fields; no `paymentPrefs` (the adapter has no such record) |
| GET /api/x402/risk-quote/:agentId?pair=HBAR-USDC | x402 | no payment header: 402 + `PAYMENT-REQUIRED`. `PAYMENT-SIGNATURE` or `X-PAYMENT`: verify, I1 check, settle, 3 HCS events. 409 replay, 403 builder/fleet payer, 503 upstream |
| POST /api/agents/:id/defi-tick | X-ADMIN-KEY | body `{live?:true, venue?:"hedera"\|"uniswap", amount}`; without `live` returns the decision only |
| POST /api/evolution/run | X-ADMIN-KEY | body `{live?:true}`; without `live` returns the plan only |

All routes: 60 req/min/IP, CORS from `CORS_ORIGIN` (default: none). Admin key compared in constant time.
`DEMO_READONLY=yes`: write routes and paid x402 requests return 503.

## LIVE-guarded paths (need `LIVE_MODE=yes` in env AND a per-call flag)

HederaAdapter: `verifyX402`, `settleX402`, `publishHcsEvent`, `createAgentAccount`, `sweepBalance`, `executeDefiAction`, `payX402Resource`.
UniswapHookAdapter: `setAgentPolicy`, `pruneAgent`, `executeGuardedSwap` (signs with the agent key, never the owner key).
EvolutionController: ENS writes and spawn/prune only with `{live:true}` plus `LIVE_MODE=yes`. Read-only: `fetchHcsEvents`, mirror GETs, facilitator `/supported`, price quotes, ENS resolve.

## Behaviour worth knowing

- Money is bigint micro-USD. HBAR quote amounts round up, credited revenue is the quoted micro-USD price.
- Facilitator or RPC: 10 s timeout, one retry after 1500 ms, then 503. No receipt is ever fabricated.
- If a prune step fails the agent is set PAUSED (stops selling), no EVOLUTION_PRUNE is published, and the failure is returned and logged. PAUSED agents are not retried automatically.
- `executeGuardedSwap` returns `txHash` of all zeros with `allowed:false` when the swap was rejected in simulation (nothing broadcast).
- `sweepBalance` returns `txId ""` when the balance is zero (nothing sent).
- If HCS publish fails after a settled payment, the signal is still returned with `ledgerPending:true`; the event is cached in SQLite only and needs an operator to re-publish.
- Testnet SaucerSwap HBAR/USDC pool is badly mispriced and shallow (HEDERA_NOTES.md), so HBAR quote conversion and risk scores on testnet are demo-grade only.

## Env

See `.env.example`. Required in full mode: the shared base config, `ADMIN_API_KEY` (16+ chars), `HEDERA_OPERATOR_ID/KEY`, `HEDERA_TREASURY_ID`, `BLOCKY402_FACILITATOR_URL`, `DESK_PRIVATE_KEY` (hook owner and ENS name owner), `AGENT_GUARD_HOOK_ADDRESS`, `HOOK_TRUSTED_ROUTER`, `POOL_CURRENCY0/1`, `AGENT_KEYS`.

## Human steps before the first real payment

1. Create the HCS topic (hedera-spike `create-topic.ts`, `CONFIRM_LIVE=yes`) and set `HEDERA_HCS_TOPIC_ID`. The operator key must be the topic submit key.
2. Create the agent Hedera accounts (ECDSA, funded with testnet HBAR); with `X402_ASSET=USDC` also associate token 0.0.429274 on every agent account.
3. Put the agents in `agents.json`; export `AGENT_KEYS`, `HEDERA_OPERATOR_KEY`, `DESK_PRIVATE_KEY`, `ADMIN_API_KEY` in the shell.
4. Deploy AgentGuardHook, set `setTrustedRouter`, create the pool, fund agent EOAs and approve the router; fill the hook/pool env vars. Finish the ENSv2 steps in ENS_NOTES.md.
5. Have an external (non-builder) wallet pay: HBAR payer needs no association. Set `BUILDER_WALLETS` first.
6. Start with `LIVE_MODE=yes`, call the 402 route unpaid and check the body, then pay once and confirm the HCS message and HashScan.
7. Not yet verified live: Blocky402 `/verify` and `/settle` responses, SaucerSwap swap calldata, HCS submit, ENS write paths, hook calls on a deployed hook (no Anvil/Foundry on this machine).
8. Spawning a child needs `HEDERA_NEW_KEY` (ECDSA key generated offline, one per spawn); its key must then be added to `AGENT_KEYS` by hand and the server restarted.
