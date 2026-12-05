import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { network } from "hardhat";
import { concat, encodeAbiParameters, getContractAddress, keccak256, zeroAddress, zeroHash, type Address, type Hex } from "viem";
import {
  E18,
  anyRevert,
  currentTick,
  expectRevert,
  makeSetup,
} from "./_common.js";
import { CREATE2_DEPLOYER, FLAG_MASK, HOOK_FLAGS } from "../audit/_setup.js";

describe("AUDIT2 breaker / admin attacks", async function () {
  const { viem, networkHelpers } = await network.create();
  const [owner, agent, guardian, rogue, other] = await viem.getWalletClients();
  const testClient = await viem.getTestClient();
  const setup = () => makeSetup(viem, testClient, owner, agent, guardian, rogue);
  const VB = "VolatilityCircuitBreakerActive(int24,int24)";
  const asWallet = (addr: Address, w: any) => viem.getContractAt("AgentGuardHook", addr, { client: { wallet: w } });

  it("(5) guardian moves >200 ticks; normal agent blocked (also after window expiry); non-owner reset reverts; owner reset restores service", async () => {
    const d = await networkHelpers.loadFixture(setup);
    await d.submit(owner, 100n * E18, await d.sign(guardian, 100n * E18)); // guardian: no breaker
    const anchor0 = Number(await d.hook.read.lastTick([d.poolId]));
    const tick1 = await currentTick(d.manager, d.poolId);
    console.log(`      (5) anchor=${anchor0} tick after guardian swap=${tick1} drift=${tick1 - anchor0}`);
    assert.ok(Math.abs(tick1 - anchor0) > 200);
    await expectRevert(d.submit(owner, 1n, await d.sign(agent, 1n)), VB);
    await networkHelpers.time.increase(301);
    await expectRevert(d.submit(owner, 1n, await d.sign(agent, 1n)), VB);
    assert.equal(Number(await d.hook.read.lastTick([d.poolId])), anchor0, "anchor walked");
    for (const w of [agent, guardian, rogue]) {
      await expectRevert((await asWallet(d.hook.address, w)).write.resetVolatilityAnchor([d.key]), "OwnableUnauthorizedAccount(address)");
    }
    await d.hook.write.resetVolatilityAnchor([d.key]);
    assert.equal(Number(await d.hook.read.lastTick([d.poolId])), await currentTick(d.manager, d.poolId));
    await d.submit(owner, 1n, await d.sign(agent, 1n)); // service restored
    // breaker is armed again relative to the new anchor
    await networkHelpers.time.increase(301);
    await d.hook.write.resetVolatilityAnchor([d.key]);
    await d.submit(owner, 100n * E18, await d.sign(guardian, 100n * E18));
    await expectRevert(d.submit(owner, 1n, await d.sign(agent, 1n)), VB);
  });

  it("(6a) setBreakerParams bounds and access control", async () => {
    const d = await networkHelpers.loadFixture(setup);
    const E = "InvalidBreakerParams()";
    const bad: [number, bigint][] = [
      [0, 300n],
      [-1, 300n],
      [-200, 300n],
      [10001, 300n],
      [200, 0n],
      [200, 86401n],
      [200, 2n ** 64n - 1n],
    ];
    for (const [t, w] of bad) await expectRevert(d.hook.write.setBreakerParams([t, w]), E);
    // state untouched by failed calls
    assert.equal(await d.hook.read.maxTickDeltaPerWindow(), 200);
    assert.equal(await d.hook.read.volatilityWindowSec(), 300n);
    // inclusive boundaries
    await d.hook.write.setBreakerParams([1, 1n]);
    await d.hook.write.setBreakerParams([10000, 86400n]);
    assert.equal(await d.hook.read.maxTickDeltaPerWindow(), 10000);
    assert.equal(await d.hook.read.volatilityWindowSec(), 86400n);
    await expectRevert((await asWallet(d.hook.address, rogue)).write.setBreakerParams([200, 300n]), "OwnableUnauthorizedAccount(address)");
    await expectRevert((await asWallet(d.hook.address, agent)).write.setTrustedRouter([rogue.account.address, true]), "OwnableUnauthorizedAccount(address)");
  });

  it("(6b) constructor bounds (mined CREATE2 deploys; control with valid args succeeds)", async () => {
    const d = await networkHelpers.loadFixture(setup);
    const artifact = await (await import("hardhat")).artifacts.readArtifact("AgentGuardHook");
    async function tryDeploy(initialOwner: Address, t: number, w: bigint) {
      const args = encodeAbiParameters(
        [{ type: "address" }, { type: "address" }, { type: "int24" }, { type: "uint64" }],
        [d.manager.address, initialOwner, t, w],
      );
      const initCode = concat([artifact.bytecode as Hex, args]);
      const h = keccak256(initCode);
      let salt: Hex = zeroHash;
      let addr: Address = zeroAddress;
      for (let i = 0n; ; i++) {
        salt = `0x${i.toString(16).padStart(64, "0")}`;
        addr = getContractAddress({ opcode: "CREATE2", from: CREATE2_DEPLOYER, salt, bytecodeHash: h });
        if ((BigInt(addr) & FLAG_MASK) === HOOK_FLAGS) break;
      }
      let ok = true;
      try {
        await owner.sendTransaction({ to: CREATE2_DEPLOYER, data: concat([salt, initCode]), gas: 8_000_000n });
      } catch {
        ok = false;
      }
      const code = await (await viem.getPublicClient()).getCode({ address: addr });
      return ok && !!code && code !== "0x";
    }
    const o = owner.account.address;
    assert.equal(await tryDeploy(o, 1, 1n), true, "control (1,1) must deploy");
    assert.equal(await tryDeploy(o, 10000, 86400n), true, "control (10000,86400) must deploy");
    assert.equal(await tryDeploy(o, 0, 300n), false, "t=0");
    assert.equal(await tryDeploy(o, 10001, 300n), false, "t=10001");
    assert.equal(await tryDeploy(o, 200, 0n), false, "w=0");
    assert.equal(await tryDeploy(o, 200, 86401n), false, "w=86401");
    assert.equal(await tryDeploy(zeroAddress, 200, 300n), false, "owner=0");
  });

  it("(7) Ownable2Step: old owner stays owner until accept; wrong/pending account cannot act early; accept transfers", async () => {
    const d = await networkHelpers.loadFixture(setup);
    const hookAs = (w: any) => asWallet(d.hook.address, w);
    await d.hook.write.transferOwnership([rogue.account.address]);
    assert.equal((await d.hook.read.owner()).toLowerCase(), owner.account.address.toLowerCase());
    assert.equal((await d.hook.read.pendingOwner()).toLowerCase(), rogue.account.address.toLowerCase());
    await d.hook.write.setTrustedRouter([other.account.address, true]); // old owner still works
    // pending owner has no power before accepting
    await expectRevert((await hookAs(rogue)).write.setTrustedRouter([other.account.address, false]), "OwnableUnauthorizedAccount(address)");
    // wrong account cannot accept
    for (const w of [agent, other, guardian]) await expectRevert((await hookAs(w)).write.acceptOwnership(), "OwnableUnauthorizedAccount(address)");
    // non-owner cannot start a transfer or overwrite the pending owner
    await expectRevert((await hookAs(agent)).write.transferOwnership([agent.account.address]), "OwnableUnauthorizedAccount(address)");
    // owner can retarget pending; previous pending can no longer accept
    await d.hook.write.transferOwnership([other.account.address]);
    await expectRevert((await hookAs(rogue)).write.acceptOwnership(), "OwnableUnauthorizedAccount(address)");
    await (await hookAs(other)).write.acceptOwnership();
    assert.equal((await d.hook.read.owner()).toLowerCase(), other.account.address.toLowerCase());
    await expectRevert(d.hook.write.setTrustedRouter([rogue.account.address, true]), "OwnableUnauthorizedAccount(address)"); // old owner now locked out
    await expectRevert(d.hook.write.resetVolatilityAnchor([d.key]), "OwnableUnauthorizedAccount(address)");
    await (await hookAs(other)).write.resetVolatilityAnchor([d.key]);
  });
});
