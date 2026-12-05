import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { network } from "hardhat";
import {
  type Address,
  type Hex,
  concat,
  encodeAbiParameters,
  getContractAddress,
  keccak256,
  toFunctionSelector,
  zeroAddress,
  zeroHash,
} from "viem";
import { poolIdOf, signHookData } from "./audit/_setup.js";

const CREATE2_DEPLOYER: Address = "0x4e59b44847b379578588920cA78FbF26c0B4956C";
// Runtime code of the canonical deterministic deployment proxy (not present on the in-process network).
const CREATE2_RUNTIME: Hex =
  "0x7fffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffe03601600081602082378035828234f58015156039578182fd5b8082525050506014600cf3";
const HOOK_FLAGS = 0xc0n; // BEFORE_SWAP (1<<7) | AFTER_SWAP (1<<6)
const FLAG_MASK = 0x3fffn;
const SQRT_PRICE_1_1 = 79228162514264337593543950336n;
const MIN_SQRT = 4295128739n + 1n;
const MAX_SQRT = 1461446703485210103287273052203988822378723970342n - 1n;
const E18 = 10n ** 18n;

const selector = (sig: string) => toFunctionSelector(sig).slice(2);

describe("AgentGuardHook", async function () {
  const { viem, networkHelpers } = await network.create();
  const [owner, agent, rogue, newOwner] = await viem.getWalletClients();
  const publicClient = await viem.getPublicClient();
  const testClient = await viem.getTestClient();

  async function setup() {
    await testClient.setCode({ address: CREATE2_DEPLOYER, bytecode: CREATE2_RUNTIME });

    const manager = await viem.deployContract("PoolManager", [owner.account.address]);
    const swapRouter = await viem.deployContract("PoolSwapTest", [manager.address]);
    const otherRouter = await viem.deployContract("PoolSwapTest", [manager.address]);
    const liqRouter = await viem.deployContract("PoolModifyLiquidityTest", [manager.address]);

    // Mine a CREATE2 salt whose address carries exactly the hook flags.
    const artifact = await (await import("hardhat")).artifacts.readArtifact("AgentGuardHook");
    const args = encodeAbiParameters(
      [{ type: "address" }, { type: "address" }, { type: "int24" }, { type: "uint64" }],
      [manager.address, owner.account.address, 200, 300n],
    );
    const initCode = concat([artifact.bytecode as Hex, args]);
    const initHash = keccak256(initCode);
    let salt: Hex = zeroHash;
    let hookAddr: Address = zeroAddress;
    for (let i = 0n; ; i++) {
      salt = `0x${i.toString(16).padStart(64, "0")}`;
      hookAddr = getContractAddress({ opcode: "CREATE2", from: CREATE2_DEPLOYER, salt, bytecodeHash: initHash });
      if ((BigInt(hookAddr) & FLAG_MASK) === HOOK_FLAGS) break;
    }
    await owner.sendTransaction({ to: CREATE2_DEPLOYER, data: concat([salt, initCode]) });
    const hook = await viem.getContractAt("AgentGuardHook", hookAddr);

    const tA = await viem.deployContract("MockToken", ["A", "A"]);
    const tB = await viem.deployContract("MockToken", ["B", "B"]);
    const [t0, t1] = BigInt(tA.address) < BigInt(tB.address) ? [tA, tB] : [tB, tA];
    for (const t of [t0, t1]) {
      await t.write.mint([owner.account.address, 1000n * E18]);
      for (const r of [swapRouter, otherRouter, liqRouter]) await t.write.approve([r.address, 2n ** 255n]);
    }

    const key = { currency0: t0.address, currency1: t1.address, fee: 3000, tickSpacing: 60, hooks: hookAddr };
    await manager.write.initialize([key, SQRT_PRICE_1_1]);
    await liqRouter.write.modifyLiquidity([
      key,
      { tickLower: -120, tickUpper: 120, liquidityDelta: 1000n * E18, salt: zeroHash },
      "0x",
    ]);

    await hook.write.setTrustedRouter([swapRouter.address, true]);
    await hook.write.setAgentPolicy([agent.account.address, keccak256("0x01"), E18, 3n * E18, false]);

    const poolId = poolIdOf(key);
    const swapRaw = (router: typeof swapRouter, amountSpecified: bigint, data: Hex, zeroForOne = true) =>
      router.write.swap([
        key,
        { zeroForOne, amountSpecified, sqrtPriceLimitX96: zeroForOne ? MIN_SQRT : MAX_SQRT },
        { takeClaims: false, settleUsingBurn: false },
        data,
      ]);
    const auth = (signer: any, router: { address: Address }, amountSpecified: bigint, zeroForOne = true, o: object = {}) =>
      signHookData(signer, hook, { router: router.address, poolId, zeroForOne, amountSpecified, ...o });
    const swap = async (router = swapRouter, amount = 10n ** 15n, signer: any = agent, zeroForOne = true) =>
      swapRaw(router, -amount, await auth(signer, router, -amount, zeroForOne), zeroForOne);

    return { hook, swap, swapRaw, auth, swapRouter, otherRouter, key, poolId };
  }

  async function expectRevert(p: Promise<unknown>, sig: string) {
    await assert.rejects(p, (e: Error) => {
      const text = `${e.message} ${(e as any).details ?? ""} ${JSON.stringify((e as any).cause ?? "", (_, v) => (typeof v === "bigint" ? v.toString() : v))}`;
      assert.ok(text.toLowerCase().includes(selector(sig)), `expected ${sig} (${selector(sig)}), got: ${e.message.slice(0, 400)}`);
      return true;
    });
  }

  it("encodes the hook permissions in its address (I6 precondition)", async () => {
    const { hook } = await networkHelpers.loadFixture(setup);
    assert.equal(BigInt(hook.address) & FLAG_MASK, HOOK_FLAGS);
  });

  it("allows a compliant swap, emits AgentSwapAllowed and tracks dailySpent", async () => {
    const { hook, swap } = await networkHelpers.loadFixture(setup);
    const hash = await swap();
    const receipt = await publicClient.getTransactionReceipt({ hash });
    console.log("      gas used (swap incl. hook):", receipt.gasUsed);
    const events = await publicClient.getContractEvents({
      address: hook.address,
      abi: hook.abi,
      eventName: "AgentSwapAllowed",
      fromBlock: receipt.blockNumber,
      strict: true,
    });
    assert.equal(events.length, 1);
    assert.equal(events[0].args.agent.toLowerCase(), agent.account.address.toLowerCase());
    assert.equal(events[0].args.amount, 10n ** 15n);
    const p = await hook.read.agentPolicies([agent.account.address]);
    assert.equal(p[5], 10n ** 15n); // dailySpent
  });

  it("reverts a swap above maxSwapAmount with AgentCapExceeded", async () => {
    const { swap } = await networkHelpers.loadFixture(setup);
    await expectRevert(swap(undefined, E18 + 1n), "AgentCapExceeded(address,uint256,uint256)");
  });

  it("enforces dailyLimit and resets after 24h", async () => {
    const { hook, swap } = await networkHelpers.loadFixture(setup);
    await hook.write.setAgentPolicy([agent.account.address, keccak256("0x01"), E18, 2n * 10n ** 16n, false]);
    await swap(undefined, 10n ** 16n);
    await swap(undefined, 10n ** 16n);
    await expectRevert(swap(undefined, 1n), "DailyLimitExceeded(address,uint256,uint256)");
    await networkHelpers.time.increase(86401);
    await swap(undefined, 10n ** 16n);
  });

  it("blocks a pruned agent forever (I3)", async () => {
    const { hook, swap } = await networkHelpers.loadFixture(setup);
    await hook.write.pruneAgent([agent.account.address]);
    assert.equal(await hook.read.isAuthorized([agent.account.address]), false);
    await expectRevert(swap(), "AgentNotAuthorized(address)");
    await expectRevert(
      hook.write.setAgentPolicy([agent.account.address, zeroHash, E18, E18, false]),
      "AgentAlreadyPruned(address)",
    );
  });

  it("rejects an unknown agent and an untrusted router (I6)", async () => {
    const { swap, otherRouter } = await networkHelpers.loadFixture(setup);
    await expectRevert(swap(undefined, 10n ** 15n, rogue), "AgentNotAuthorized(address)");
    await expectRevert(swap(otherRouter), "UntrustedRouter(address)");
  });

  it("restricts admin functions to the owner", async () => {
    const { hook } = await networkHelpers.loadFixture(setup);
    const asRogue = await viem.getContractAt("AgentGuardHook", hook.address, { client: { wallet: rogue } });
    await expectRevert(asRogue.write.pruneAgent([agent.account.address]), "OwnableUnauthorizedAccount(address)");
    await expectRevert(asRogue.write.setTrustedRouter([rogue.account.address, true]), "OwnableUnauthorizedAccount(address)");
    await expectRevert(asRogue.write.setBreakerParams([100, 100n]), "OwnableUnauthorizedAccount(address)");
  });

  it("rejects a rogue naming the agent in hookData (H1)", async () => {
    const { hook, swapRaw, auth, swapRouter } = await networkHelpers.loadFixture(setup);
    const data = await auth(rogue, swapRouter, -(10n ** 15n), true, { agent: agent.account.address });
    await expectRevert(swapRaw(swapRouter, -(10n ** 15n), data), "InvalidSignature()");
    assert.equal((await hook.read.agentPolicies([agent.account.address]))[5], 0n);
  });

  it("rejects a replayed nonce and an expired deadline", async () => {
    const { swapRaw, auth, swapRouter } = await networkHelpers.loadFixture(setup);
    const amt = -(10n ** 15n);
    const data = await auth(agent, swapRouter, amt, true, { nonce: 7n });
    await swapRaw(swapRouter, amt, data);
    await expectRevert(swapRaw(swapRouter, amt, data), "NonceUsed(address,uint256)");
    const stale = await auth(agent, swapRouter, amt, true, { deadline: 1n });
    await expectRevert(swapRaw(swapRouter, amt, stale), "SignatureExpired(uint256)");
  });

  it("rejects a signature reused for another amount, direction, pool or router", async () => {
    const { hook, swapRaw, auth, swapRouter, otherRouter } = await networkHelpers.loadFixture(setup);
    await hook.write.setTrustedRouter([otherRouter.address, true]);
    const amt = -(10n ** 15n);
    const data = await auth(agent, swapRouter, amt, true);
    await expectRevert(swapRaw(swapRouter, amt - 1n, data), "InvalidSignature()");
    await expectRevert(swapRaw(swapRouter, amt, data, false), "InvalidSignature()");
    await expectRevert(swapRaw(otherRouter, amt, data), "InvalidSignature()");
    const otherPool = await auth(agent, swapRouter, amt, true, { poolId: keccak256("0x02") });
    await expectRevert(swapRaw(swapRouter, amt, otherPool), "InvalidSignature()");
    await swapRaw(swapRouter, amt, data); // the untampered signature still works
  });

  it("reverts exact-output swaps (amountSpecified > 0)", async () => {
    const { swapRaw, auth, swapRouter } = await networkHelpers.loadFixture(setup);
    const data = await auth(agent, swapRouter, 1000n);
    await expectRevert(swapRaw(swapRouter, 1000n, data), "ExactOutputNotSupported()");
  });

  it("rejects empty or malformed hookData", async () => {
    const { swapRaw, swapRouter } = await networkHelpers.loadFixture(setup);
    // the hook's abi.decode of empty hookData reverts with no data; the PoolManager wraps it
    await expectRevert(swapRaw(swapRouter, -1000n, "0x"), "WrappedError(address,bytes4,bytes,bytes)");
  });

  it("rejects a deadline further than MAX_SIGNATURE_VALIDITY (300s) ahead", async () => {
    const { swapRaw, auth, swapRouter } = await networkHelpers.loadFixture(setup);
    const amt = -(10n ** 15n);
    const now = BigInt(await networkHelpers.time.latest());
    const far = await auth(agent, swapRouter, amt, true, { deadline: now + 400n });
    await expectRevert(swapRaw(swapRouter, amt, far), "DeadlineTooFar()");
    const ok = await auth(agent, swapRouter, amt, true, { deadline: now + 300n });
    await swapRaw(swapRouter, amt, ok);
  });

  it("cancelNonce burns only the caller's own nonce", async () => {
    const { hook, swapRaw, auth, swapRouter } = await networkHelpers.loadFixture(setup);
    const amt = -(10n ** 15n);
    const data = await auth(agent, swapRouter, amt, true, { nonce: 42n });
    const asRogue = await viem.getContractAt("AgentGuardHook", hook.address, { client: { wallet: rogue } });
    await asRogue.write.cancelNonce([42n]); // burns rogue's nonce 42, not the agent's
    assert.equal(await hook.read.usedNonces([rogue.account.address, 42n]), true);
    assert.equal(await hook.read.usedNonces([agent.account.address, 42n]), false);
    const asAgent = await viem.getContractAt("AgentGuardHook", hook.address, { client: { wallet: agent } });
    await asAgent.write.cancelNonce([42n]);
    assert.equal(await hook.read.usedNonces([agent.account.address, 42n]), true);
    await expectRevert(swapRaw(swapRouter, amt, data), "NonceUsed(address,uint256)");
  });

  it("renounceOwnership reverts", async () => {
    const { hook } = await networkHelpers.loadFixture(setup);
    await expectRevert(hook.write.renounceOwnership(), "RenounceDisabled()");
    assert.equal((await hook.read.owner()).toLowerCase(), owner.account.address.toLowerCase());
  });

  it("rejects a zero-address agent policy", async () => {
    const { hook } = await networkHelpers.loadFixture(setup);
    await expectRevert(hook.write.setAgentPolicy([zeroAddress, zeroHash, E18, E18, false]), "InvalidAgent()");
  });

  it("setBreakerParams enforces bounds and updates the breaker", async () => {
    const { hook } = await networkHelpers.loadFixture(setup);
    for (const [d, w] of [[0, 300n], [10001, 300n], [200, 0n], [200, 86401n]] as const)
      await expectRevert(hook.write.setBreakerParams([d, w]), "InvalidBreakerParams()");
    await hook.write.setBreakerParams([10000, 86400n]);
    assert.equal(await hook.read.maxTickDeltaPerWindow(), 10000);
    assert.equal(await hook.read.volatilityWindowSec(), 86400n);
    await hook.write.setBreakerParams([1, 1n]);
    assert.equal(await hook.read.maxTickDeltaPerWindow(), 1);
  });

  it("constructor rejects out-of-bounds breaker params", async () => {
    const manager = await viem.deployContract("PoolManager", [owner.account.address]);
    await expectRevert(
      viem.deployContract("AgentGuardHook", [manager.address, owner.account.address, 0, 300n]),
      "InvalidBreakerParams()",
    );
  });

  it("uses two-step ownership transfer (Ownable2Step)", async () => {
    const { hook } = await networkHelpers.loadFixture(setup);
    await hook.write.transferOwnership([newOwner.account.address]);
    assert.equal((await hook.read.owner()).toLowerCase(), owner.account.address.toLowerCase());
    assert.equal((await hook.read.pendingOwner()).toLowerCase(), newOwner.account.address.toLowerCase());
    const asNew = await viem.getContractAt("AgentGuardHook", hook.address, { client: { wallet: newOwner } });
    await expectRevert(hook.write.acceptOwnership(), "OwnableUnauthorizedAccount(address)");
    await asNew.write.acceptOwnership();
    assert.equal((await hook.read.owner()).toLowerCase(), newOwner.account.address.toLowerCase());
  });

  it("trips the volatility breaker on a swap that moves price > 200 ticks, unless guardian override", async () => {
    const { hook, swap } = await networkHelpers.loadFixture(setup);
    await hook.write.setAgentPolicy([agent.account.address, keccak256("0x01"), 500n * E18, 500n * E18, false]);
    await expectRevert(swap(undefined, 100n * E18), "VolatilityCircuitBreakerActive(int24,int24)");
    await hook.write.setAgentPolicy([agent.account.address, keccak256("0x01"), 500n * E18, 500n * E18, true]);
    await swap(undefined, 100n * E18);
  });
});
