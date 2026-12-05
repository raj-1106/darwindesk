import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { network } from "hardhat";
import { keccak256, zeroHash } from "viem";
import { E18, DAY, MAX_SQRT, MIN_SQRT, deployAll, expectRevert, fund, signHookData } from "./_setup.js";

describe("AUDIT daily window / policy reset / prune", async function () {
  const { viem, networkHelpers } = await network.create();
  const [owner, agent] = await viem.getWalletClients();
  const testClient = await viem.getTestClient();
  const LIMIT = 10n ** 16n;
  const DL = "DailyLimitExceeded(address,uint256,uint256)";

  async function setup() {
    const d = await deployAll(viem, testClient, owner);
    await fund(viem, d, owner, [d.swapRouter.address, d.liqRouter.address]);
    await d.liqRouter.write.modifyLiquidity([
      d.key,
      { tickLower: -120, tickUpper: 120, liquidityDelta: 1000n * E18, salt: zeroHash },
      "0x",
    ]);
    await d.hook.write.setTrustedRouter([d.swapRouter.address, true]);
    await d.hook.write.setAgentPolicy([agent.account.address, keccak256("0x01"), E18, LIMIT, false]);
    // alternate direction so price does not drift
    let dir = true;
    const swap = async (amount: bigint) => {
      const zeroForOne = dir;
      dir = !dir;
      const data = await signHookData(agent, d.hook, {
        router: d.swapRouter.address,
        poolId: d.poolId,
        zeroForOne,
        amountSpecified: -amount,
      });
      return d.swapRouter.write.swap([
        d.key,
        { zeroForOne, amountSpecified: -amount, sqrtPriceLimitX96: zeroForOne ? MIN_SQRT : MAX_SQRT },
        { takeClaims: false, settleUsingBurn: false },
        data,
      ]);
    };
    const pol = async () => d.hook.read.agentPolicies([agent.account.address]);
    return { ...d, swap, pol };
  }

  it("(4a) many small swaps hit dailyLimit exactly; +1 wei reverts", async () => {
    const { swap, pol } = await networkHelpers.loadFixture(setup);
    const step = LIMIT / 10n;
    for (let i = 0; i < 10; i++) await swap(step);
    assert.equal((await pol())[5], LIMIT);
    await expectRevert(swap(1n), DL);
  });

  it("(4b) boundary: ws+86399 same window (reverts), ws+86400 resets", async () => {
    const { swap, pol } = await networkHelpers.loadFixture(setup);
    await swap(LIMIT);
    const ws = BigInt((await pol())[6]);
    // failed txs via estimateGas happen at pending-block timestamp; mine a block at ws+86399 then test
    await networkHelpers.time.increaseTo(ws + BigInt(DAY) - 2n);
    await networkHelpers.time.setNextBlockTimestamp(ws + BigInt(DAY) - 1n);
    await expectRevert(swap(1n), DL);
    await networkHelpers.time.increaseTo(ws + BigInt(DAY) - 1n);
    await networkHelpers.time.setNextBlockTimestamp(ws + BigInt(DAY));
    await swap(LIMIT);
    const p = await pol();
    assert.equal(p[5], LIMIT);
    assert.equal(BigInt(p[6]), ws + BigInt(DAY));
  });

  it("(4c) after reset, only one more LIMIT is available", async () => {
    const { swap, pol } = await networkHelpers.loadFixture(setup);
    await swap(LIMIT);
    const ws = BigInt((await pol())[6]);
    await networkHelpers.time.increaseTo(ws + BigInt(DAY) - 1n);
    await networkHelpers.time.setNextBlockTimestamp(ws + BigInt(DAY));
    await swap(LIMIT);
    await expectRevert(swap(1n), DL);
    console.log("      (4c) fixed window: LIMIT at ws and LIMIT at ws+86400 allowed back-to-back (2x LIMIT within ~1 day)");
  });

  it("(5) setAgentPolicy mid-window does NOT reset dailySpent/windowStart", async () => {
    const { hook, swap, pol } = await networkHelpers.loadFixture(setup);
    await swap(LIMIT);
    const before = await pol();
    await hook.write.setAgentPolicy([agent.account.address, keccak256("0x01"), E18, LIMIT, false]);
    const after = await pol();
    assert.equal(after[5], before[5], "dailySpent reset by setAgentPolicy");
    assert.equal(after[6], before[6], "windowStart reset by setAgentPolicy");
    await expectRevert(swap(1n), DL);
    await hook.write.setAgentPolicy([agent.account.address, keccak256("0x01"), E18, 1n, false]);
    await expectRevert(swap(1n), DL);
  });

  it("(6) pruned agent: swap blocked, re-setAgentPolicy blocked, re-trust does not help", async () => {
    const { hook, swap, swapRouter } = await networkHelpers.loadFixture(setup);
    await swap(10n ** 15n);
    await hook.write.pruneAgent([agent.account.address]);
    await expectRevert(swap(10n ** 15n), "AgentNotAuthorized(address)");
    await expectRevert(
      hook.write.setAgentPolicy([agent.account.address, zeroHash, E18, E18, false]),
      "AgentAlreadyPruned(address)",
    );
    await hook.write.setTrustedRouter([swapRouter.address, false]);
    await hook.write.setTrustedRouter([swapRouter.address, true]);
    await expectRevert(swap(10n ** 15n), "AgentNotAuthorized(address)");
    await hook.write.pruneAgent([agent.account.address]);
    assert.equal(await hook.read.isAuthorized([agent.account.address]), false);
  });

  it("(6b) pruning an unknown address permanently bans it (owner-only)", async () => {
    const { hook } = await networkHelpers.loadFixture(setup);
    const fresh = "0x000000000000000000000000000000000000dEaD" as const;
    await hook.write.pruneAgent([fresh]);
    await expectRevert(hook.write.setAgentPolicy([fresh, zeroHash, 1n, 1n, false]), "AgentAlreadyPruned(address)");
  });
});
