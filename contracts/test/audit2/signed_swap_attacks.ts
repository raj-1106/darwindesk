import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { network } from "hardhat";
import { concat, hexToBigInt, keccak256, numberToHex, size, slice, type Hex } from "viem";
import {
  E18,
  SECP_N,
  SWAP_AUTH_TYPES,
  SQRT_1_1,
  MIN_SQRT,
  anyRevert,
  decodeHookData,
  encodeHookData,
  expectRevert,
  deployAll,
  makeSetup,
  poolIdOf,
  signHookData,
} from "./_common.js";

describe("AUDIT2 signed-swap attacks", async function () {
  const { viem, networkHelpers } = await network.create();
  const [owner, agent, guardian, rogue] = await viem.getWalletClients();
  const testClient = await viem.getTestClient();
  const setup = () => makeSetup(viem, testClient, owner, agent, guardian, rogue);

  it("(1a) valid signed swap submitted by a different wallet: executes with signed params only; payer is the submitter; agent quota charged", async () => {
    const d = await networkHelpers.loadFixture(setup);
    const hd = await d.sign(agent, 3n * E18);
    const t0Before = await d.t0.read.balanceOf([rogue.account.address]);
    await d.submit(rogue, 3n * E18, hd);
    const paid = t0Before - (await d.t0.read.balanceOf([rogue.account.address]));
    console.log(`      (1a) rogue paid ${paid} of t0, agent dailySpent=${await d.spent(agent)}`);
    assert.equal(paid, 3n * E18);
    assert.equal(await d.spent(agent), 3n * E18);
    // victim's original submission is now a nonce replay
    await expectRevert(d.submit(agent, 3n * E18, hd), "NonceUsed(address,uint256)");
  });

  it("(1a-2) front-runner cannot change signed fields (amount/direction) even with the agent's hookData", async () => {
    const d = await networkHelpers.loadFixture(setup);
    const hd = await d.sign(agent, 3n * E18);
    await expectRevert(d.submit(rogue, 4n * E18, hd), "InvalidSignature()");
    await expectRevert(d.submit(rogue, 3n * E18, hd, false), "InvalidSignature()");
    assert.equal(await d.hook.read.usedNonces([agent.account.address, decodeHookData(hd).nonce]), false);
  });

  const TIGHT = (SQRT_1_1 * 9999n) / 10000n; // ~ -2 ticks, forces a partial fill of a 3e18 swap

  it("(1b) sqrtPriceLimitX96 is signed: a front-runner changing it gets InvalidSignature and burns nothing", async () => {
    const d = await networkHelpers.loadFixture(setup);
    const hd = await d.sign(agent, 3n * E18); // signed with the default (no-limit) bound
    await expectRevert(d.submit(rogue, 3n * E18, hd, true, TIGHT), "InvalidSignature()");
    await expectRevert(d.submit(rogue, 3n * E18, hd, true, MIN_SQRT + 1n), "InvalidSignature()");
    assert.equal(await d.hook.read.usedNonces([agent.account.address, decodeHookData(hd).nonce]), false);
    assert.equal(await d.spent(agent), 0n);
    await d.submit(rogue, 3n * E18, hd); // the untampered limit still works
  });

  it("(1c) partial fill (agent-signed tight limit) refunds the unfilled quota", async () => {
    const d = await networkHelpers.loadFixture(setup);
    const hd = await d.sign(agent, 3n * E18, true, { sqrtPriceLimitX96: TIGHT });
    const b = await d.t0.read.balanceOf([rogue.account.address]);
    await d.submit(rogue, 3n * E18, hd, true, TIGHT);
    const paid = b - (await d.t0.read.balanceOf([rogue.account.address]));
    assert.ok(paid > 0n && paid < 3n * E18, "limit did not cause a partial fill");
    assert.equal(await d.spent(agent), paid, "quota must equal the amount actually filled");
  });

  it("(1d) full fill charges the full signed amount", async () => {
    const d = await networkHelpers.loadFixture(setup);
    await d.submit(rogue, 3n * E18, await d.sign(agent, 3n * E18));
    assert.equal(await d.spent(agent), 3n * E18);
  });

  it("(1e) refund frees quota for later swaps in the same window", async () => {
    const d = await networkHelpers.loadFixture(setup);
    await d.hook.write.setAgentPolicy([agent.account.address, keccak256("0x01"), 500n * E18, 3n * E18, false]);
    await d.submit(rogue, 3n * E18, await d.sign(agent, 3n * E18, true, { sqrtPriceLimitX96: TIGHT }), true, TIGHT);
    const used = await d.spent(agent);
    assert.ok(used < 3n * E18);
    // remaining headroom is exactly limit - used
    await d.submit(rogue, 3n * E18 - used, await d.sign(agent, 3n * E18 - used));
  });

  it("(1f) replay on a different hook (EIP-712 verifyingContract) or chainId reverts InvalidSignature", async () => {
    const d = await networkHelpers.loadFixture(setup);
    const other = await deployAll(viem, testClient, owner); // second hook = different domain
    assert.notEqual(other.hook.address.toLowerCase(), d.hook.address.toLowerCase());
    const base = { router: d.swapRouter.address, poolId: d.poolId, zeroForOne: true, amountSpecified: -3n * E18 };
    const forOtherHook = await signHookData(agent, other.hook, base);
    await expectRevert(d.submit(rogue, 3n * E18, forOtherHook), "InvalidSignature()");
    const chainId = await agent.getChainId();
    const forOtherChain = await signHookData(agent, d.hook, { ...base, chainId: chainId + 1 });
    await expectRevert(d.submit(rogue, 3n * E18, forOtherChain), "InvalidSignature()");
    await d.submit(rogue, 3n * E18, await signHookData(agent, d.hook, base)); // control
  });

  it("(2) high-s malleated signature is rejected and does not burn the nonce; compact EIP-2098 form cannot double-spend the nonce", async () => {
    const d = await networkHelpers.loadFixture(setup);
    const hd = await d.sign(agent, 3n * E18);
    const { agent: a, deadline, nonce, signature } = decodeHookData(hd);
    assert.equal(size(signature), 65);
    const r = slice(signature, 0, 32);
    const s = hexToBigInt(slice(signature, 32, 64));
    const v = Number(hexToBigInt(slice(signature, 64, 65)));
    const hiS = numberToHex(SECP_N - s, { size: 32 });
    const flipped = numberToHex(v === 27 ? 28 : 27, { size: 1 });
    const malleated = encodeHookData(a, deadline, nonce, concat([r, hiS, flipped]));
    await expectRevert(d.submit(owner, 3n * E18, malleated), "InvalidSignature()");
    assert.equal(await d.hook.read.usedNonces([a, nonce]), false);
    // original still valid -> nonce keyed on nonce, not on signature bytes
    await d.submit(owner, 3n * E18, hd);
    // compact (64-byte, EIP-2098) variant of the same signature after consumption
    const yParityAndS = v === 28 ? s | (1n << 255n) : s;
    const compact = encodeHookData(a, deadline, nonce, concat([r, numberToHex(yParityAndS, { size: 32 })]));
    try {
      await d.submit(owner, 3n * E18, compact);
      assert.fail("compact replay succeeded");
    } catch (e: any) {
      if (e.message?.includes("compact replay succeeded")) throw e;
      const raw: string = (e.walk?.((x: any) => typeof x?.data === "string")?.data ?? "").toLowerCase();
      console.log(`      (2) compact replay: raw len=${raw.length} NonceUsed sel=${raw.includes("2af71f10")} InvalidSignature sel=${raw.includes("8baa579f")} raw=${raw.slice(0, 40)}`);
      // OZ 5.6.1 tryRecover only accepts 65-byte signatures, so the compact form is InvalidSignature (no second spend either way)
      assert.ok(raw.includes("8baa579f") || raw.includes("2af71f10"), "compact form must fail with InvalidSignature or NonceUsed");
    }
    assert.equal(await d.spent(agent), 3n * E18, "double spend of quota");
  });

  it("(3) signature for swap A reused on swap B: amount, direction, router, pool, nonce-field, deadline-field, domain", async () => {
    const d = await networkHelpers.loadFixture(setup);
    const A = 3n * E18;
    const hd = await d.sign(agent, A);
    const f = decodeHookData(hd);
    await expectRevert(d.submit(owner, 2n * E18, hd), "InvalidSignature()"); // amount
    await expectRevert(d.submit(owner, A, hd, false), "InvalidSignature()"); // direction
    // router: trust otherRouter, replay the same hookData through it
    await d.hook.write.setTrustedRouter([d.otherRouter.address, true]);
    await expectRevert(d.submit(owner, A, hd, true, undefined, d.otherRouter), "InvalidSignature()");
    // pool: second pool with same hook
    const key2 = { ...d.key, fee: 500, tickSpacing: 10 };
    await d.manager.write.initialize([key2, SQRT_1_1]);
    assert.notEqual(poolIdOf(key2), d.poolId);
    await expectRevert(
      d.swapRouter.write.swap([key2, d.params(A), d.settings, hd], { account: owner.account }),
      "InvalidSignature()",
    );
    // tampered nonce / deadline / agent fields
    await expectRevert(d.submit(owner, A, encodeHookData(f.agent, f.deadline, f.nonce + 1n, f.signature)), "InvalidSignature()");
    await expectRevert(d.submit(owner, A, encodeHookData(f.agent, f.deadline + 1n, f.nonce, f.signature)), "InvalidSignature()");
    await expectRevert(d.submit(owner, A, encodeHookData(guardian.account.address, f.deadline, f.nonce, f.signature)), "InvalidSignature()");
    // cross-domain: same message signed under wrong chainId / verifyingContract / name / version
    const chainId = await agent.getChainId();
    const msg = {
      agent: agent.account.address,
      router: d.swapRouter.address,
      poolId: d.poolId,
      zeroForOne: true,
      amountSpecified: -A,
      sqrtPriceLimitX96: MIN_SQRT,
      nonce: 9001n,
      deadline: f.deadline,
    };
    const base = { name: "AgentGuardHook", version: "1", chainId, verifyingContract: d.hook.address };
    const variants: Record<string, any> = {
      wrongChain: { ...base, chainId: chainId + 1 },
      wrongContract: { ...base, verifyingContract: d.otherRouter.address },
      wrongName: { ...base, name: "Other" },
      wrongVersion: { ...base, version: "2" },
    };
    for (const [label, domain] of Object.entries(variants)) {
      const sig = await agent.signTypedData({ account: agent.account, domain, types: SWAP_AUTH_TYPES, primaryType: "SwapAuth", message: msg });
      await assert.rejects(d.submit(owner, A, encodeHookData(msg.agent, msg.deadline, msg.nonce, sig)), undefined, label);
      await expectRevert(d.submit(owner, A, encodeHookData(msg.agent, msg.deadline, msg.nonce, sig)), "InvalidSignature()");
    }
    // control: correct domain with same message succeeds
    const good = await agent.signTypedData({ account: agent.account, domain: base, types: SWAP_AUTH_TYPES, primaryType: "SwapAuth", message: msg });
    await d.submit(owner, A, encodeHookData(msg.agent, msg.deadline, msg.nonce, good));
    // none of the failed attempts consumed the original nonce
    assert.equal(await d.hook.read.usedNonces([agent.account.address, f.nonce]), false);
    await d.submit(owner, A, hd);
  });

  it("(4) garbage / truncated / oversized / mis-encoded hookData", async () => {
    const d = await networkHelpers.loadFixture(setup);
    const A = 3n * E18;
    const hd = await d.sign(agent, A);
    const f = decodeHookData(hd);
    const cases: Record<string, Hex> = {
      empty: "0x",
      oneByte: "0x01",
      garbage32: keccak256("0x01"),
      truncatedBy32: slice(hd, 0, size(hd) - 32),
      onlyHead: slice(hd, 0, 128),
      emptySig: encodeHookData(f.agent, f.deadline, f.nonce, "0x"),
      sig64zero: encodeHookData(f.agent, f.deadline, f.nonce, ("0x" + "00".repeat(65)) as Hex),
      sig66: encodeHookData(f.agent, f.deadline, f.nonce, concat([f.signature, "0x00"])),
      sig130: encodeHookData(f.agent, f.deadline, f.nonce, concat([f.signature, f.signature])),
      zeroAgent: encodeHookData("0x0000000000000000000000000000000000000000", f.deadline, f.nonce, f.signature),
      // bytes offset pointing outside the data
      badOffset: concat([slice(hd, 0, 96), numberToHex(2n ** 200n, { size: 32 }), slice(hd, 128)]),
    };
    for (const [label, h] of Object.entries(cases)) {
      await assert.rejects(d.submit(owner, A, h), undefined, `${label} should revert`);
    }
    assert.equal(await d.hook.read.usedNonces([f.agent, f.nonce]), false);
    assert.equal(await d.spent(agent), 0n);
    // oversized: valid ABI with trailing junk is tolerated by abi.decode (informational) and behaves as the signed swap
    const probe = async (label: string, mk: (h: Hex) => Hex) => {
      const h = await d.sign(agent, A);
      let ok = true;
      try {
        await d.submit(owner, A, mk(h));
      } catch {
        ok = false;
      }
      console.log(`      (4) ${label}: accepted=${ok} (signed fields unchanged, so not exploitable)`);
    };
    await probe("valid ABI + 96 trailing junk bytes", (h) => concat([h, ("0x" + "ab".repeat(96)) as Hex]));
    await probe("valid ABI minus 1 byte of trailing sig padding", (h) => slice(h, 0, size(h) - 1));
    // a deliberately inflated hookData (big blob in dynamic sig) is just an invalid signature
    await anyRevert(d.submit(owner, A, encodeHookData(f.agent, f.deadline, 777n, ("0x" + "11".repeat(4096)) as Hex)));
  });

  it("(8) nonce and quota roll back when the swap reverts later (breaker, cap, daily limit)", async () => {
    const d = await networkHelpers.loadFixture(setup);
    // breaker revert in afterSwap (after nonce burned in beforeSwap)
    const big = 100n * E18;
    const hd = await d.sign(agent, big, true, { nonce: 5001n });
    await expectRevert(d.submit(owner, big, hd), "VolatilityCircuitBreakerActive(int24,int24)");
    assert.equal(await d.hook.read.usedNonces([agent.account.address, 5001n]), false);
    assert.equal(await d.spent(agent), 0n);
    // cap revert
    const over = 600n * E18;
    const hd2 = await d.sign(agent, over, true, { nonce: 5002n });
    await expectRevert(d.submit(owner, over, hd2), "AgentCapExceeded(address,uint256,uint256)");
    assert.equal(await d.hook.read.usedNonces([agent.account.address, 5002n]), false);
    // the same nonce is still usable for a valid swap with a fresh signature
    const ok = await d.sign(agent, 3n * E18, true, { nonce: 5001n });
    await d.submit(owner, 3n * E18, ok);
    assert.equal(await d.hook.read.usedNonces([agent.account.address, 5001n]), true);
  });

  it("(9) deadline == block.timestamp passes; deadline == block.timestamp - 1 expires", async () => {
    const d = await networkHelpers.loadFixture(setup);
    const T = BigInt(await networkHelpers.time.latest()) + 1000n;
    const hdEq = await d.sign(agent, 3n * E18, true, { deadline: T, nonce: 6001n });
    await networkHelpers.time.setNextBlockTimestamp(T);
    await d.submit(owner, 3n * E18, hdEq);
    const blk = await (await viem.getPublicClient()).getBlock();
    assert.equal(blk.timestamp, T, "swap block timestamp must equal deadline");
    // one second late
    const hdLate = await d.sign(agent, 3n * E18, true, { deadline: T + 10n, nonce: 6002n });
    await networkHelpers.time.setNextBlockTimestamp(T + 11n);
    await expectRevert(d.submit(owner, 3n * E18, hdLate), "SignatureExpired(uint256)");
    assert.equal(await d.hook.read.usedNonces([agent.account.address, 6002n]), false);
  });

  it("(10) agent pruned between signing and submitting: signed swap rejected, cannot be re-authorized", async () => {
    const d = await networkHelpers.loadFixture(setup);
    const hd = await d.sign(agent, 3n * E18);
    await d.hook.write.pruneAgent([agent.account.address]);
    await expectRevert(d.submit(owner, 3n * E18, hd), "AgentNotAuthorized(address)");
    await expectRevert(
      d.hook.write.setAgentPolicy([agent.account.address, keccak256("0x01"), 1n, 1n, false]),
      "AgentAlreadyPruned(address)",
    );
    await expectRevert(d.submit(owner, 3n * E18, hd), "AgentNotAuthorized(address)");
  });
});
