import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { network } from "hardhat";
import { keccak256, zeroHash } from "viem";
import { E18, MAX_SQRT, MIN_SQRT, currentTick, deployAll, expectRevert, fund, signHookData } from "./_setup.js";

describe("AUDIT volatility breaker", async function () {
  const { viem, networkHelpers } = await network.create();
  const [owner, agent, guardian, rogue] = await viem.getWalletClients();
  const testClient = await viem.getTestClient();
  const VB = "VolatilityCircuitBreakerActive(int24,int24)";

  async function setup() {
    const d = await deployAll(viem, testClient, owner);
    await fund(viem, d, owner, [d.swapRouter.address, d.liqRouter.address]);
    for (const [lo, hi] of [
      [-120, 120],
      [-6000, 6000],
    ])
      await d.liqRouter.write.modifyLiquidity([
        d.key,
        { tickLower: lo, tickUpper: hi, liquidityDelta: 1000n * E18, salt: zeroHash },
        "0x",
      ]);
    await d.hook.write.setTrustedRouter([d.swapRouter.address, true]);
    await d.hook.write.setAgentPolicy([agent.account.address, keccak256("0x01"), 500n * E18, 5000n * E18, false]);
    await d.hook.write.setAgentPolicy([guardian.account.address, keccak256("0x02"), 500n * E18, 5000n * E18, true]);
    // `who` signs the SwapAuth; `owner` sends the tx (and pays). `nameAgent` lets a signer name a different agent.
    const swap = async (who: any, amount: bigint, zeroForOne = true, nameAgent?: `0x${string}`) =>
      d.swapRouter.write.swap([
        d.key,
        { zeroForOne, amountSpecified: -amount, sqrtPriceLimitX96: zeroForOne ? MIN_SQRT : MAX_SQRT },
        { takeClaims: false, settleUsingBurn: false },
        await signHookData(who, d.hook, {
          router: d.swapRouter.address,
          poolId: d.poolId,
          zeroForOne,
          amountSpecified: -amount,
          agent: nameAgent,
        }),
      ]);
    const tick = () => currentTick(d.manager, d.poolId);
    const anchor = async () => Number(await d.hook.read.lastTick([d.poolId]));
    return { ...d, swap, tick, anchor };
  }

  it("(7a) many small swaps (<200 ticks each) in one 300s window: cumulative drift past 200 is caught", async () => {
    const { swap, tick, anchor } = await networkHelpers.loadFixture(setup);
    const log: string[] = [];
    let reverted = false;
    for (let i = 0; i < 20 && !reverted; i++) {
      const t0 = await tick();
      try {
        await swap(agent, 3n * E18);
        const t1 = await tick();
        log.push(`swap${i}: tick ${t0}->${t1} (step ${t1 - t0}) anchor=${await anchor()} cumulative=${t1 - (await anchor())}`);
        assert.ok(Math.abs(t1 - (await anchor())) <= 200, "cumulative drift > 200 was allowed");
      } catch (e: any) {
        if (e.message?.startsWith?.("cumulative")) throw e;
        log.push(`swap${i}: REVERTED at tick ${t0} anchor=${await anchor()} (${e.message.toLowerCase().includes("b4bb4e04") ? "breaker" : e.message.slice(0, 80)})`);
        reverted = true;
      }
    }
    console.log("      " + log.join("\n      "));
    assert.ok(reverted, "never tripped");
  });

  it("(7b) pacing: each window may move <= 200 ticks from its anchor (rate limit); a drift beyond the limit never re-bases", async () => {
    const { swap, tick, anchor } = await networkHelpers.loadFixture(setup);
    const start = await tick();
    while ((await tick()) > start - 130) await swap(agent, 3n * E18);
    await networkHelpers.time.increase(301);
    const mid = await tick();
    while ((await tick()) > mid - 130) await swap(agent, 3n * E18);
    const end = await tick();
    console.log(`      (7b) start=${start} mid=${mid} end=${end} total drift=${start - end}; anchor=${await anchor()}`);
    assert.ok(start - end <= 400, `drifted ${start - end} ticks, more than 2 windows' worth`);
    // A guardian pushes the price far past the limit; the baseline must not follow it, however many windows pass.
    await swap(guardian, 100n * E18);
    const anchored = await anchor();
    for (let i = 0; i < 3; i++) {
      await networkHelpers.time.increase(301);
      await expectRevert(swap(agent, 1n), VB);
      assert.equal(await anchor(), anchored, "anchor walked to the drifted price");
    }
  });

  it("(7c) a single swap >200 ticks that starts right after window expiry is still caught", async () => {
    const { swap } = await networkHelpers.loadFixture(setup);
    await swap(agent, 1n * E18);
    await networkHelpers.time.increase(400);
    await expectRevert(swap(agent, 100n * E18), VB);
  });

  it("(7d) opposite-direction: swap back toward anchor passes; overshoot past +200 is caught", async () => {
    const { swap, tick, anchor } = await networkHelpers.loadFixture(setup);
    await swap(agent, 1n * E18); // opens window
    const a = await anchor();
    while ((await tick()) > a - 100) await swap(agent, 3n * E18);
    await swap(agent, 12n * E18, false); // back toward/through anchor
    console.log(`      (7d) anchor=${a} tick now=${await tick()}`);
    await expectRevert(swap(agent, 100n * E18, false), VB);
  });

  it("(7e) guardian can move >200 ticks; normal agents stay blocked across windows until the owner resets the anchor", async () => {
    const { swap, tick, anchor, hook, key } = await networkHelpers.loadFixture(setup);
    await swap(guardian, 100n * E18);
    const before = await anchor();
    console.log(`      (7e) after guardian swap tick=${await tick()} anchor=${before}`);
    await expectRevert(swap(agent, 1n), VB);
    await networkHelpers.time.increase(301);
    await expectRevert(swap(agent, 1n), VB); // window expired, drift > max: anchor kept
    assert.equal(await anchor(), before);
    // only the owner can reset
    const asAgent = await viem.getContractAt("AgentGuardHook", hook.address, { client: { wallet: agent } });
    await expectRevert(asAgent.write.resetVolatilityAnchor([key]), "OwnableUnauthorizedAccount(address)");
    await hook.write.resetVolatilityAnchor([key]);
    assert.equal(await anchor(), await tick());
    await swap(agent, 1n);
  });

  it("(7f) rogue naming guardian agent in hookData is rejected (no override inheritance)", async () => {
    const d = await networkHelpers.loadFixture(setup); const { swap } = d;
    await expectRevert(swap(rogue, 100n * E18, true, guardian.account.address), "InvalidSignature()");
  });

  it("(7g) resetVolatilityAnchor emits VolatilityAnchorReset", async () => {
    const { hook, key, poolId, tick } = await networkHelpers.loadFixture(setup);
    await hook.write.resetVolatilityAnchor([key]);
    const logs = await (await viem.getPublicClient()).getContractEvents({
      address: hook.address,
      abi: hook.abi,
      eventName: "VolatilityAnchorReset",
      fromBlock: 0n,
      strict: true,
    });
    assert.equal(logs.length, 1);
    assert.equal(logs[0].args.poolId, poolId);
    assert.equal(logs[0].args.tick, await tick());
  });
});
