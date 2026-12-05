# DarwinDesk

DarwinDesk is a testnet MVP of a small fleet of rule-based trading agents that sell risk signals over x402 on Hedera, record every event on a Hedera Consensus Service (HCS) topic, and are limited on-chain by a Uniswap v4 hook. Agents that fail are pruned and new ones can be spawned. The hook, the ledger and the signal seller run today on testnets. It uses no real funds and has had no human audit.

Frontend: https://github.com/Kartikvyas1604/Darwin-desk

## Architecture

| Path | What it is |
| --- | --- |
| `contracts/` | `AgentGuardHook`, a Uniswap v4 hook (Hardhat 3 + viem). Per-swap cap, rolling 24h limit, trusted router, EIP-712 signed agent authorization in `hookData`, volatility circuit breaker, permanent agent pruning. Details in [contracts/README.md](contracts/README.md). |
| `packages/shared/` | Deterministic core: types, bigint-only P&L engine, adapter interfaces, zod env config. No floats; money is micro-USDC `bigint`. See [packages/shared/README.md](packages/shared/README.md). |
| `services/desk-server/` | Express 5 service. x402 seller on Hedera, HCS ledger (HCS is canonical, SQLite is a cache), ENS adapter, evolution controller (spawn and prune), Uniswap hook adapter. See [services/desk-server/README.md](services/desk-server/README.md). |
| `services/hedera-spike/` | Scripts used to test Hedera pieces before building the server: create account and topic, submit to HCS, x402 buyer and seller, SaucerSwap quote and swap, guard. Notes in [HEDERA_NOTES.md](services/hedera-spike/HEDERA_NOTES.md). |

## Live facts (testnet only)

Uniswap v4 hook, Sepolia (chain 11155111), source: [contracts/README.md](contracts/README.md).

- Hook: [`0x3c97Eb5260c84bcaE81C2fAbc661D32668cA40C0`](https://sepolia.etherscan.io/address/0x3c97Eb5260c84bcaE81C2fAbc661D32668cA40C0)
- Allowed swap, succeeded: [`0xa796...8448`](https://sepolia.etherscan.io/tx/0xa79691930b95c69b5b67a7ad3bb3b03072efed8a89fa2ac3e5076e3d82d78448)
- Over-cap swap, reverted with `AgentCapExceeded` (confirmed by replaying the transaction with `eth_call`): [`0xfcb8...350a`](https://sepolia.etherscan.io/tx/0xfcb8722133dc071b1948d198a8d347f6d666c50bf515b8eea04a87b3008d350a)

Hedera testnet:

- HCS topic `0.0.11744303`.
- Event #2 `REVENUE_X402` and event #3 `DECISION` come from a self-funded smoke test. The buyer was the builder's own wallet `0.0.11747379`. This is a test of the payment path. It is not revenue from outside users.
- Agent accounts (from [services/desk-server/agents.json](services/desk-server/agents.json)):

| Agent | Hedera account | Strategy |
| --- | --- | --- |
| guard-01 | `0.0.11747368` | LIQUIDATION_GUARD |
| maker-02 | `0.0.11747370` | VOLATILITY_MAKER |
| scout-03 | `0.0.11747372` | SIGNAL_SCOUT |

## What it is not

- Testnet only. Do not use with real funds.
- The ENS names in `agents.json` (for example `guard-01.darwindesk.eth`) are planned. `darwindesk.eth` is not registered. The runbook in [services/desk-server/ENS_NOTES.md](services/desk-server/ENS_NOTES.md) says nothing has been broadcast, and the adapter's write paths were only tested against a mocked client.
- The agents are rule-based. There is no LLM in `services/desk-server/src`.
- The hook was reviewed by AI agents. It has had no human audit and no professional audit. See [AI_USE.md](AI_USE.md).
- No outside party has paid for a signal yet.

## Status

| Area | Status | Evidence |
| --- | --- | --- |
| AgentGuardHook deployed on Sepolia, allowed and blocked swap | Real | Transactions above; tests in `contracts/test/` |
| Hook Etherscan source verification, fuzz and invariant tests | Not done | [contracts/README.md](contracts/README.md) "Not done" |
| Deterministic P&L engine (`packages/shared`) | Real | Code and tests in the package |
| HCS ledger and x402 seller on Hedera testnet | Partial | One self-funded smoke test, topic `0.0.11744303`. Blocky402 `/verify` and `/settle` and other paths are listed as "not yet verified live" in the desk-server README |
| Evolution (spawn and prune) | Partial | Code and unit tests in `services/desk-server`. Live spawn and prune not shown |
| ENS adapter | Partial | Read and resolve work against ENSv2 Sepolia. Name not registered. Write paths untested on chain |
| Hook calls from desk-server on the deployed hook | Partial | Adapter exists. Listed as not yet verified live |
| Outside revenue | Not done | No external payer |
| Human security audit | Not done | |
| Mainnet | Not done | |

## Run

Requires Node 24.

```bash
cd services/desk-server
npm ci
npm test                                  # no network, no chain
cp agents.example.json agents.json        # or keep the committed agents.json
DEMO_READONLY=yes node --env-file=.env src/index.ts   # read-only mode
node --env-file=.env src/index.ts         # full mode, needs all live config
```

Create `.env` from `.env.example` yourself and never commit it. `DEMO_READONLY=yes` makes write routes and paid x402 requests return 503. Full mode refuses to start unless all live config is present. Live paths also need `LIVE_MODE=yes` plus a per-call flag. The deploy kit (systemd unit, Caddyfile, secrets loader, checklist) is in [services/desk-server/deploy/](services/desk-server/deploy/).

Contracts: see the Setup section of [contracts/README.md](contracts/README.md).

## Other files

- [FEEDBACK.md](FEEDBACK.md): Uniswap v4 developer feedback.
- [AI_USE.md](AI_USE.md): how AI was used.
- [LICENSE](LICENSE): MIT.
