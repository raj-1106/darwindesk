# Decisions

Design decisions for `AgentGuardHook`. Each entry has a date, the decision and the reason.

**1. Breaker runs in afterSwap**
Date: 2026-12-04
Decision: The volatility circuit breaker is enforced in `afterSwap`, not `beforeSwap`.
Reason: In `beforeSwap` the current tick equals the last recorded tick, so the check never trips. `beforeSwap` opens the window and `afterSwap` compares against its anchor.

**2. `pruned` flag (invariant I3)**
Date: 2026-12-04
Decision: `AgentPolicy` has a `pruned` flag that `setAgentPolicy` checks.
Reason: Without it the owner could re-authorize a pruned agent. Pruning is meant to be permanent.

**3. Signed hookData**
Date: 2026-12-04
Decision: `hookData` carries an EIP-712 `SwapAuth` signature bound to agent, router, pool, direction, amount, price limit, nonce and deadline.
Reason: In `beforeSwap`, `sender` is the router. An agent address passed in plain `hookData` can be spoofed by anyone through a trusted router. Our first audit pass found this.

**4. Import v4-core from periphery's lib**
Date: 2026-12-04
Decision: Import v4-core as `@uniswap/v4-periphery/lib/v4-core/src/...`.
Reason: Periphery 1.0.3 bundles its own v4-core copy. Importing the standalone package gave `IPoolManager to IPoolManager` type errors.

**5. Exact-output swaps rejected**
Date: 2026-12-04
Decision: `amountSpecified > 0` reverts with `ExactOutputNotSupported`.
Reason: For exact-output swaps `amountSpecified` is an output amount, so a per-input cap would apply to the wrong token.

**6. Deadline cap of 300 seconds**
Date: 2026-12-04
Decision: A signature deadline more than 300 s ahead reverts with `DeadlineTooFar`.
Reason: Short validity limits how long a leaked, unused authorization stays usable.

**7. renounceOwnership disabled, Ownable2Step**
Date: 2026-12-04
Decision: `renounceOwnership()` reverts with `RenounceDisabled`. Ownership transfers are two-step.
Reason: Renouncing would make pruning and router control impossible forever. Two-step transfer avoids handing ownership to a wrong address.

**8. Quota charged for the actual fill**
Date: 2026-12-04
Decision: `beforeSwap` reserves the signed amount and `afterSwap` refunds unfilled input to the daily quota.
Reason: A partial fill (for example at a price limit) should not use up the full daily limit.

**9. Hardhat run in WSL**
Date: 2026-12-04
Decision: We run Hardhat from WSL.
Reason: Windows Application Control blocked the native EDR binary (`edr.win32-x64-msvc.node`).

**10. Hook v1 superseded by v2**
Date: 2026-12-04
Decision: Deployed hook v1 `0xaf00B3f764BadAF3DB85F3A7CEc553fB5C29C0c0` is superseded by v2 `0x3c97Eb5260c84bcaE81C2fAbc661D32668cA40C0`.
Reason: An AI-agent review found that v1 trusted unauthenticated `hookData`. v2 uses signed `hookData`. Do not use v1.
