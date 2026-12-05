# DarwinDesk — Contracts

Hardhat 3 + viem project for `AgentGuardHook`, a Uniswap v4 hook that gates swaps to authorized agents. This folder holds the contracts only. The Hedera/x402 seller, HCS ledger, ENS adapter and backend are in `services/` and `packages/`; see the [root README](../README.md).

## What's done

- **Contract:** [contracts/AgentGuardHook.sol](contracts/AgentGuardHook.sol) (Solidity 0.8.26, Uniswap v4 periphery 1.0.3)
  - per-swap cap (`maxSwapAmount`) and rolling 24h limit (`dailyLimit`)
  - trusted-router check (`trustedRouters`)
  - agent authentication: `hookData = abi.encode(agent, deadline, nonce, signature)`, where the agent signs EIP-712 `SwapAuth` (domain `AgentGuardHook` v1) over router, pool, direction, amount, nonce and deadline; nonces are single-use
  - per-pool volatility circuit breaker (default 200 ticks / 300 s), with a guardian override
  - agent pruning that cannot be undone (`pruned` flag)
  - owner-only admin (two-step ownership): `setTrustedRouter`, `setAgentPolicy`, `pruneAgent`, `setBreakerParams`, `resetVolatilityAnchor`
- **Tests:** [test/AgentGuardHook.ts](test/AgentGuardHook.ts), passing (plus audit suite in test/audit). They cover an allowed swap, the cap, the daily limit and its reset, prune permanence, an untrusted router, owner-only admin and the breaker. Only the breaker test was mutation-checked.
- **Scripts:**
  - [scripts/deployHook.ts](scripts/deployHook.ts) mines a CREATE2 salt so the address carries the `BEFORE_SWAP | AFTER_SWAP` flags, then deploys.
  - [scripts/demoAllowedAndBlocked.ts](scripts/demoAllowedAndBlocked.ts) creates a pool on the hook and sends one allowed and one over-cap swap.
  - [scripts/whoOwns.ts](scripts/whoOwns.ts) prints the hook, its owner and your signer.

## Sepolia (chain 11155111)

| Item | Value |
| --- | --- |
| AgentGuardHook (current, fixes from AI-agent review) | [`0x3c97Eb5260c84bcaE81C2fAbc661D32668cA40C0`](https://sepolia.etherscan.io/address/0x3c97Eb5260c84bcaE81C2fAbc661D32668cA40C0) |
| Deploy tx | [`0x589f…0c93`](https://sepolia.etherscan.io/tx/0x589ff86e87cdd9550e6c9632d388e55d900ee9e6368abb855449db0f592d0c93) (block 12269901) |
| Allowed swap (current hook) | [`0xa796…8448`](https://sepolia.etherscan.io/tx/0xa79691930b95c69b5b67a7ad3bb3b03072efed8a89fa2ac3e5076e3d82d78448) (success) |
| Blocked swap (current hook) | [`0xfcb8…350a`](https://sepolia.etherscan.io/tx/0xfcb8722133dc071b1948d198a8d347f6d666c50bf515b8eea04a87b3008d350a) (reverted with `AgentCapExceeded`, confirmed by `eth_call` replay) |
| Demo tokens | `0x5a726d7a37ab54674021e0c9b2eccb03383e999a` / `0xed4307b67c31ee87a3f8cfd4dc149e0be11c1d10` |
| Demo router (PoolSwapTest) | `0x979ad56948822ba34a2be0c1110e60709579f480` |
| Superseded v1 hook (unauthenticated hookData, do not use) | [`0xaf00…29C0c0`](https://sepolia.etherscan.io/address/0xaf00B3f764BadAF3DB85F3A7CEc553fB5C29C0c0) |
| v1 allowed swap | [`0xaa61…2ef7`](https://sepolia.etherscan.io/tx/0xaa61ccb60fd3ca9b60b506b6732ede4d7fe7ac8c4ef7e542f67b3fb5698f2ef7) (made against v1; rerun demo against the current hook) |
| v1 blocked swap | [`0x3aeb…93ad`](https://sepolia.etherscan.io/tx/0x3aebc954f95a89e629d78fd63f52a317d361cbb47e89717799971d3c116a93ad) (v1) |

PoolManager used: `0xE03A1074c86CFeDd5C142C4F04F1a1536e203543`, taken from the Uniswap deployments page on 2026-12-04. Re-check it before reuse.

## Contract map

All references are to [contracts/AgentGuardHook.sol](contracts/AgentGuardHook.sol).

| Item | Line |
| --- | --- |
| `getHookPermissions` (beforeSwap, afterSwap) | [85](contracts/AgentGuardHook.sol#L85) |
| `SWAP_AUTH_TYPEHASH` (EIP-712 `SwapAuth`) | [40](contracts/AgentGuardHook.sol#L40) |
| `setTrustedRouter` | [92](contracts/AgentGuardHook.sol#L92) |
| `setAgentPolicy` | [97](contracts/AgentGuardHook.sol#L97) |
| `pruneAgent` | [115](contracts/AgentGuardHook.sol#L115) |
| `setBreakerParams` | [122](contracts/AgentGuardHook.sol#L122) |
| `resetVolatilityAnchor` | [127](contracts/AgentGuardHook.sol#L127) |
| `renounceOwnership` (reverts) | [136](contracts/AgentGuardHook.sol#L136) |
| `cancelNonce` | [145](contracts/AgentGuardHook.sol#L145) |
| `_beforeSwap` | [152](contracts/AgentGuardHook.sol#L152) |
| `_afterSwap` | [197](contracts/AgentGuardHook.sol#L197) |
| `_verifyAgent` (signature check) | [232](contracts/AgentGuardHook.sol#L232) |

Line numbers match the file as of 2026-12-04.

## Verify it yourself

- Hook on Sepolia: [`0x3c97…40C0`](https://sepolia.etherscan.io/address/0x3c97Eb5260c84bcaE81C2fAbc661D32668cA40C0)
- Allowed swap: [`0xa796…8448`](https://sepolia.etherscan.io/tx/0xa79691930b95c69b5b67a7ad3bb3b03072efed8a89fa2ac3e5076e3d82d78448) (success)
- Over-cap swap: [`0xfcb8…350a`](https://sepolia.etherscan.io/tx/0xfcb8722133dc071b1948d198a8d347f6d666c50bf515b8eea04a87b3008d350a) (reverted). The revert is `AgentCapExceeded`, wrapped in PoolManager's `WrappedError`. We checked this by replaying the transaction with `eth_call`.

This is a testnet MVP. The code was reviewed by AI agents, not by a human auditor, and has no professional audit. Do not use it with real funds.

## Setup

```
npm install
cp .env.example .env   # fill SEPOLIA_RPC_URL, DEPLOYER_PRIVATE_KEY, POOL_MANAGER_ADDRESS, AGENT_GUARD_HOOK_ADDRESS
npx hardhat test
npx hardhat run scripts/deployHook.ts --network sepolia
npx hardhat run scripts/demoAllowedAndBlocked.ts --network sepolia
```

Windows Application Control can block Hardhat's native binary (`edr.win32-x64-msvc.node`). If so, run from WSL. Do not run `npm i --no-save` for a single package in this folder: it prunes the other OS's binary. To restore both:

```
npm i --no-save --force @nomicfoundation/edr-win32-x64-msvc@0.26.0 @nomicfoundation/edr-linux-x64-gnu@0.26.0
```

## Deviations from the spec

- **Volatility breaker runs in `afterSwap`, not `beforeSwap`.** In `beforeSwap` the current tick always equals the last recorded tick, so the check would never trip. `beforeSwap` opens the window; `afterSwap` reverts if the price moved more than the limit from the window's start.
- **Swaps are authenticated with an agent EIP-712 signature in `hookData`.** The earlier empty-`hookData`/`msgSender()` path is removed, so the `IMsgSender` interface is gone.
- **Exact-output swaps revert (`ExactOutputNotSupported`).** `maxSwapAmount` and `dailyLimit` are input-token amounts.
- **Breaker anchor is re-based only when the price is within the limit of the old anchor.** After a larger move (for example by a guardian agent) normal agents stay blocked until the owner calls `resetVolatilityAnchor`. `setBreakerParams` (maxTickDelta 1..10000, window 1s..1 day) is owner-only.
- **Ownership is `Ownable2Step`; `setAgentPolicy(address(0))` reverts.**
- **`pruned` flag added** so `setAgentPolicy` reverts for a pruned agent (invariant I3).
- **The signed `SwapAuth` includes `sqrtPriceLimitX96`.** A front-runner can no longer change the price limit of a copied authorization.
- **The signature deadline is capped:** `deadline > block.timestamp + 300` reverts `DeadlineTooFar`.
- **`cancelNonce(nonce)`:** any address can burn its own nonce, so an agent can revoke a leaked, unused authorization (`NonceCancelled`).
- **`renounceOwnership()` reverts (`RenounceDisabled`)**, so pruning and router control cannot be lost.
- **Quota is charged for the actual fill:** `beforeSwap` reserves the signed amount and `afterSwap` refunds the unfilled input.
- **v4-core is imported from `@uniswap/v4-periphery/lib/v4-core`.** The standalone `@uniswap/v4-core` package resolves to a second copy and causes an `IPoolManager` type conflict. The standalone package is still installed but unused.

## Limitations

- The per-swap cap and the daily-limit check apply to the signed input amount (reserved up front); only the daily quota is refunded for unfilled input.
- Agents must be EOAs (ECDSA signatures only; no ERC-1271).
- The daily limit is a fixed window, not a sliding one, so up to 2x the limit can pass around a window boundary.
- There is no per-pool allowlist: an authorized agent may swap in any pool that uses the hook.
- Within a breaker window the price may move up to `maxTickDeltaPerWindow` from the anchor, and the anchor re-bases each window, so a slow drift of up to that amount per window is possible.
- A copied signed `hookData` can still be submitted by anyone first through the trusted router, with the signed parameters only (including the price limit); the nonce is consumed by the first inclusion. The payer/submitter is not bound; a custom router that passes the original caller to the hook would close this.
- Not audited. Single owner key; production use would need a multisig.

## Not done

- Fuzz and invariant tests for I2 and I3
- Etherscan source verification

Hedera/x402, ENS and the backend live outside this folder; their status is in the [root README](../README.md).
