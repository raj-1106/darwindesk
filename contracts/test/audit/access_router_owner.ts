import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { network } from "hardhat";
import { encodeAbiParameters, keccak256, zeroAddress, zeroHash, type Hex } from "viem";
import { E18, MIN_SQRT, deployAll, expectRevert, expectEmptyRevert, fund } from "./_setup.js";

describe("AUDIT direct hook calls / msgSender router / ownership", async function () {
  const { viem, networkHelpers } = await network.create();
  const [owner, agent, rogue, other] = await viem.getWalletClients();
  const testClient = await viem.getTestClient();

  async function setup() {
    const d = await deployAll(viem, testClient, owner);
    await fund(viem, d, owner, [d.swapRouter.address, d.liqRouter.address]);
    await d.liqRouter.write.modifyLiquidity([
      d.key,
      { tickLower: -120, tickUpper: 120, liquidityDelta: 1000n * E18, salt: zeroHash },
      "0x",
    ]);
    await d.hook.write.setTrustedRouter([d.swapRouter.address, true]);
    await d.hook.write.setAgentPolicy([agent.account.address, keccak256("0x01"), E18, 3n * E18, false]);
    const asRogue = await viem.getContractAt("AgentGuardHook", d.hook.address, { client: { wallet: rogue } });
    return { ...d, asRogue };
  }

  const params = { zeroForOne: true, amountSpecified: -1000n, sqrtPriceLimitX96: MIN_SQRT };

  it("(8) direct beforeSwap/afterSwap from non-PoolManager revert with NotPoolManager", async () => {
    const { hook, asRogue, key } = await networkHelpers.loadFixture(setup);
    const data = encodeAbiParameters([{ type: "address" }], [agent.account.address]);
    await expectRevert(
      asRogue.write.beforeSwap([hook.address, key, params, data]),
      "NotPoolManager()",
    );
    await expectRevert(
      asRogue.write.afterSwap([hook.address, key, params, 0n, data]),
      "NotPoolManager()",
    );
    // even the owner cannot call them directly
    await expectRevert(hook.write.beforeSwap([hook.address, key, params, data]), "NotPoolManager()");
  });

  // Router stub whose msgSender() returns a fixed (spoofed) address. Runtime: PUSH20 addr; PUSH0; MSTORE; PUSH1 32; PUSH0; RETURN
  const stub = (a: string) => ("0x73" + a.slice(2) + "5f5260205ff3") as Hex;

  it("(9) trusted router whose msgSender() lies, empty hookData -> rejected (msgSender path removed)", async () => {
    const { hook, manager, key } = await networkHelpers.loadFixture(setup);
    const fakeRouter = "0x00000000000000000000000000000000000f4a4e" as const;
    await testClient.setCode({ address: fakeRouter, bytecode: stub(agent.account.address) });
    await hook.write.setTrustedRouter([fakeRouter, true]);
    await testClient.setBalance({ address: manager.address, value: 10n ** 20n });
    await testClient.impersonateAccount({ address: manager.address });
    // Called directly (not via the PoolManager wrapper), so the hook's own abi.decode of empty hookData reverts with no data.
    await expectEmptyRevert(hook.write.beforeSwap([fakeRouter, key, params, "0x"], { account: manager.address }));
    const p = await hook.read.agentPolicies([agent.account.address]);
    assert.equal(p[5], 0n, "agent must not be charged");
    await testClient.stopImpersonatingAccount({ address: manager.address });
  });

  it("(9b) trusted EOA / non-contract router + empty hookData fails closed", async () => {
    const { hook, manager, key } = await networkHelpers.loadFixture(setup);
    await hook.write.setTrustedRouter([other.account.address, true]);
    await testClient.setBalance({ address: manager.address, value: 10n ** 20n });
    await testClient.impersonateAccount({ address: manager.address });
    await expectEmptyRevert(hook.write.beforeSwap([other.account.address, key, params, "0x"], { account: manager.address }));
    await testClient.stopImpersonatingAccount({ address: manager.address });
  });

  it("(11a) Ownable2Step: transfer needs acceptance, a typo'd target is recoverable", async () => {
    const { hook, asRogue } = await networkHelpers.loadFixture(setup);
    await hook.write.transferOwnership([other.account.address]); // wrong address
    await expectRevert(asRogue.write.pruneAgent([agent.account.address]), "OwnableUnauthorizedAccount(address)");
    await hook.write.pruneAgent([zeroAddress]); // old owner still in control
    await hook.write.transferOwnership([rogue.account.address]); // overwrite pending owner
    await expectRevert(
      (await viem.getContractAt("AgentGuardHook", hook.address, { client: { wallet: other } })).write.acceptOwnership(),
      "OwnableUnauthorizedAccount(address)",
    );
    await asRogue.write.acceptOwnership();
    await expectRevert(hook.write.pruneAgent([agent.account.address]), "OwnableUnauthorizedAccount(address)");
    await asRogue.write.pruneAgent([agent.account.address]); // new owner works
  });

  it("(11b) renounceOwnership is disabled: owner keeps control, non-owner gets Unauthorized", async () => {
    const { hook, asRogue } = await networkHelpers.loadFixture(setup);
    await expectRevert(hook.write.renounceOwnership(), "RenounceDisabled()");
    await expectRevert(asRogue.write.renounceOwnership(), "OwnableUnauthorizedAccount(address)");
    assert.equal((await hook.read.owner()).toLowerCase(), owner.account.address.toLowerCase());
    await hook.write.pruneAgent([agent.account.address]); // owner can still act
  });
});
