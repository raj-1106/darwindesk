import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { network } from "hardhat";
import { keccak256, zeroAddress, zeroHash, type Hex } from "viem";
import { E18, MAX_SQRT, MIN_SQRT, deployAll, expectRevert, fund, signHookData } from "./_setup.js";

describe("AUDIT spoof / caps / zero policies", async function () {
  const { viem, networkHelpers } = await network.create();
  const [owner, agent, rogue] = await viem.getWalletClients();
  const testClient = await viem.getTestClient();
  const WRAPPED = "WrappedError(address,bytes4,bytes,bytes)";

  async function setup() {
    const d = await deployAll(viem, testClient, owner);
    for (const w of [owner, rogue, agent]) await fund(viem, d, w, [d.swapRouter.address, d.otherRouter.address, d.liqRouter.address]);
    await d.liqRouter.write.modifyLiquidity([
      d.key,
      { tickLower: -120, tickUpper: 120, liquidityDelta: 1000n * E18, salt: zeroHash },
      "0x",
    ]);
    await d.hook.write.setTrustedRouter([d.swapRouter.address, true]);
    await d.hook.write.setAgentPolicy([agent.account.address, keccak256("0x01"), E18, 3n * E18, false]);
    const routerAs = async (w: any, r = d.swapRouter) => viem.getContractAt("PoolSwapTest", r.address, { client: { wallet: w } });
    const swapRaw = async (w: any, amountSpecified: bigint, data: Hex, zeroForOne = true) =>
      (await routerAs(w)).write.swap([
        d.key,
        { zeroForOne, amountSpecified, sqrtPriceLimitX96: zeroForOne ? MIN_SQRT : MAX_SQRT },
        { takeClaims: false, settleUsingBurn: false },
        data,
      ]);
    // swapAs(w, amount, signer, overrides): `w` sends the tx, `signer` signs the SwapAuth (default: agent).
    const swapAs = async (w: any, amountSpecified: bigint, signer: any = agent, o: object = {}, zeroForOne = true) => {
      const data = await signHookData(signer, d.hook, { router: d.swapRouter.address, poolId: d.poolId, zeroForOne, amountSpecified, ...o });
      return swapRaw(w, amountSpecified, data, zeroForOne);
    };
    return { ...d, swapAs, swapRaw };
  }

  it("(1a) unauthorized caller via trusted router naming authorized agent in hookData is rejected (H1 fixed)", async () => {
    const { hook, swapAs } = await networkHelpers.loadFixture(setup);
    await expectRevert(swapAs(rogue, -(10n ** 15n), rogue, { agent: agent.account.address }), "InvalidSignature()");
    const p = await hook.read.agentPolicies([agent.account.address]);
    assert.equal(p[5], 0n, "agent dailySpent must not be charged");
  });

  it("(1b) rogue cannot drain the agent's daily quota; legit agent still swaps", async () => {
    const { hook, swapAs } = await networkHelpers.loadFixture(setup);
    for (let i = 0; i < 3; i++)
      await expectRevert(swapAs(rogue, -E18, rogue, { agent: agent.account.address }), "InvalidSignature()");
    await swapAs(agent, -1n);
    assert.equal((await hook.read.agentPolicies([agent.account.address]))[5], 1n);
  });

  it("(1c) rogue naming itself is rejected", async () => {
    const { swapAs } = await networkHelpers.loadFixture(setup);
    await expectRevert(swapAs(rogue, -(10n ** 15n), rogue), "AgentNotAuthorized(address)");
  });

  it("(1d) dirty upper bits revert; trailing bytes ignored", async () => {
    const { swapRaw, swapRouter, hook, poolId } = await networkHelpers.loadFixture(setup);
    const good = await signHookData(agent, hook, { router: swapRouter.address, poolId, zeroForOne: true, amountSpecified: -(10n ** 15n) });
    const dirty = (good.slice(0, 2) + "ff".repeat(12) + good.slice(26)) as Hex;
    // hook's abi.decode fails with empty data; the PoolManager wraps it
    await expectRevert(swapRaw(rogue, -(10n ** 15n), dirty), WRAPPED);
    await swapRaw(owner, -(10n ** 15n), (good + "deadbeef") as Hex);
  });

  it("(2) exact-output (positive amountSpecified) is rejected", async () => {
    const { swapAs } = await networkHelpers.loadFixture(setup);
    await expectRevert(swapAs(owner, E18), "ExactOutputNotSupported()");
    await expectRevert(swapAs(owner, E18 + 1n), "ExactOutputNotSupported()");
  });

  it("(3) amountSpecified = int256 min reverts (no cap bypass)", async () => {
    const { swapAs } = await networkHelpers.loadFixture(setup);
    // The hook computes -amountSpecified in checked arithmetic: Panic(0x11), wrapped by the PoolManager.
    const p = swapAs(owner, -(2n ** 255n));
    await expectRevert(p, WRAPPED);
    await expectRevert(swapAs(owner, -(2n ** 255n)), "Panic(uint256)");
  });

  it("(10a) zero-limit policy blocks all swaps", async () => {
    const { hook, swapAs } = await networkHelpers.loadFixture(setup);
    await hook.write.setAgentPolicy([agent.account.address, zeroHash, 0n, 0n, false]);
    await expectRevert(swapAs(owner, -1n), "AgentCapExceeded(address,uint256,uint256)");
    await hook.write.setAgentPolicy([agent.account.address, zeroHash, E18, 0n, false]);
    await expectRevert(swapAs(owner, -1n), "DailyLimitExceeded(address,uint256,uint256)");
  });

  it("(10b) zero amountSpecified is rejected", async () => {
    const { swapAs } = await networkHelpers.loadFixture(setup);
    // PoolManager.swap rejects zero before calling the hook, so this does NOT exercise the hook.
    await expectRevert(swapAs(owner, 0n), "SwapAmountCannotBeZero()");
  });

  it("(10c) policy for address(0) is rejected; naming address(0) in hookData fails", async () => {
    const { hook, swapAs } = await networkHelpers.loadFixture(setup);
    await expectRevert(hook.write.setAgentPolicy([zeroAddress, zeroHash, E18, E18, false]), "InvalidAgent()");
    await expectRevert(swapAs(rogue, -1000n, rogue, { agent: zeroAddress }), "InvalidSignature()");
  });

  it("(10d) empty hookData fails closed", async () => {
    const { swapRaw } = await networkHelpers.loadFixture(setup);
    await expectRevert(swapRaw(rogue, -1000n, "0x"), WRAPPED); // hook's abi.decode of empty data, wrapped by the PoolManager
  });
});
