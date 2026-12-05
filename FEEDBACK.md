# Uniswap v4 developer feedback

Project: `AgentGuardHook`, a v4 hook that gates swaps to authorized agents. Stack: Hardhat 3 + viem (not Foundry), `@uniswap/v4-periphery@1.0.3`, Sepolia. This is a testnet MVP. These notes cover only what we hit during this build.

## What was hard

**1. Hook address mining is Foundry-only.**
`HookMiner.sol` and every docs example we found assume Foundry. We wrote CREATE2 salt mining in TypeScript: loop over salts, compute the address with viem's `getContractAddress` (CREATE2), and accept the first address where `address & 0x3FFF == 0xC0` (the `BEFORE_SWAP | AFTER_SWAP` flags). We deploy through the `0x4e59...` deterministic deployer. A Hardhat/viem mining snippet in the docs would have saved us time. Our version is in `contracts/scripts/deployHook.ts`.

**2. Two copies of v4-core.**
`@uniswap/v4-periphery@1.0.3` bundles its own v4-core under `lib/v4-core`, and Hardhat 3 honors the package's `remappings.txt`. Importing the standalone `@uniswap/v4-core` produced `IPoolManager to IPoolManager` type errors. We import v4-core as `@uniswap/v4-periphery/lib/v4-core/src/...`. A note in the periphery README would help npm users.

**3. No artifacts for dependency contracts by default.**
Hardhat 3 does not emit artifacts for npm dependency contracts unless they are listed in `solidity.npmFilesToBuild`. The v4-core test helpers (`PoolSwapTest`, `PoolModifyLiquidityTest`) are the practical way to test a hook, but we did not find them documented for that purpose.

**4. Authenticating the caller in beforeSwap.**
In `beforeSwap`, `sender` is the router. Identity has to come from `hookData` or from the router's `msgSender()`. `PoolSwapTest` has no `msgSender()`. Passing the agent address in `hookData` is spoofable by anyone through a trusted router, and our first AI-agent review found exactly that. We moved to EIP-712 signed `hookData` bound to agent, router, poolId, direction, amount, sqrtPriceLimit, nonce and deadline. A documented pattern for authenticated `hookData` would help hook authors.

**5. Tick-delta checks in beforeSwap never trip.**
When every swap goes through the same hook, the current tick equals the last recorded tick at `beforeSwap`. A volatility check there is dead code. We enforce it in `afterSwap` against a window anchor.

**6. Exact-output swaps.**
For exact-output swaps `amountSpecified` is an output amount. A per-input cap then applies to the wrong token, so we reject exact-output swaps.

## What worked

- `BaseHook` and `Hooks.validateHookPermissions` fail clearly at deploy when the address flags do not match the permissions.
- The Sepolia deployments page lists addresses clearly.
- `PoolManager` wraps hook reverts in `WrappedError(target, selector, reason, details)`. That is correct, but explorers show the revert reason as raw bytes. A tip on decoding it would help. We confirmed our blocked swap by replaying the transaction with `eth_call`, which returned `AgentCapExceeded` inside the wrapper.

## What we would like

- A Hardhat 3 + viem hook template with salt mining and deployment.
- A docs example of signed `hookData` for caller identity.
- A note on bundled v4-core in the periphery npm package.
- A docs page on testing hooks with `PoolSwapTest` and `PoolModifyLiquidityTest`.
- A decoding example for `WrappedError`.

## Summary

| Area | Rating (our experience) |
| --- | --- |
| Core contracts and `BaseHook` | Good |
| Deployment info (Sepolia addresses) | Good |
| Hardhat/viem support in docs | Weak |
| Hook identity and `hookData` guidance | Weak |
| Revert readability on explorers | Fair |

Overall: v4 hooks are workable with Hardhat 3 and viem, but the docs assume Foundry, and the first hook-mining and import problems cost us time.
