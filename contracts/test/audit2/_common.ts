import { decodeAbiParameters, encodeAbiParameters, type Hex, keccak256, zeroHash } from "viem";
import { E18, MAX_SQRT, MIN_SQRT, SQRT_PRICE_1_1, deployAll, fund, signHookData } from "../audit/_setup.js";

export { E18, MAX_SQRT, MIN_SQRT, SQRT_PRICE_1_1 as SQRT_1_1 };
export { currentTick, expectRevert, anyRevert, signHookData, poolIdOf, deployAll, fund } from "../audit/_setup.js";

export const SWAP_AUTH_TYPES = {
  SwapAuth: [
    { name: "agent", type: "address" },
    { name: "router", type: "address" },
    { name: "poolId", type: "bytes32" },
    { name: "zeroForOne", type: "bool" },
    { name: "amountSpecified", type: "int256" },
    { name: "sqrtPriceLimitX96", type: "uint160" },
    { name: "nonce", type: "uint256" },
    { name: "deadline", type: "uint256" },
  ],
} as const;

export const SECP_N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;

export function decodeHookData(h: Hex) {
  const [agent, deadline, nonce, signature] = decodeAbiParameters(
    [{ type: "address" }, { type: "uint256" }, { type: "uint256" }, { type: "bytes" }],
    h,
  );
  return { agent, deadline, nonce, signature: signature as Hex };
}
export function encodeHookData(agent: Hex, deadline: bigint, nonce: bigint, signature: Hex): Hex {
  return encodeAbiParameters(
    [{ type: "address" }, { type: "uint256" }, { type: "uint256" }, { type: "bytes" }],
    [agent, deadline, nonce, signature],
  );
}

/** Shared fixture: pool with liquidity, trusted swapRouter, agent (normal) and guardian policies. */
export async function makeSetup(viem: any, testClient: any, owner: any, agent: any, guardian: any, rogue: any) {
  const d = await deployAll(viem, testClient, owner);
  await fund(viem, d, owner, [d.swapRouter.address, d.liqRouter.address, d.otherRouter.address]);
  await fund(viem, d, rogue, [d.swapRouter.address]);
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

  const params = (amount: bigint, zeroForOne = true, limit?: bigint) => ({
    zeroForOne,
    amountSpecified: -amount,
    sqrtPriceLimitX96: limit ?? (zeroForOne ? MIN_SQRT : MAX_SQRT),
  });
  const settings = { takeClaims: false, settleUsingBurn: false };
  const sign = (who: any, amount: bigint, zeroForOne = true, extra: any = {}) =>
    signHookData(who, d.hook, { router: d.swapRouter.address, poolId: d.poolId, zeroForOne, amountSpecified: -amount, ...extra });
  /** `sender` sends the tx (and pays); hookData supplied explicitly. */
  const submit = (sender: any, amount: bigint, hookData: Hex, zeroForOne = true, limit?: bigint, router = d.swapRouter) =>
    router.write.swap([d.key, params(amount, zeroForOne, limit), settings, hookData], { account: sender.account });
  const spent = async (a: any) => (await d.hook.read.agentPolicies([a.account.address]))[5] as bigint;
  return { ...d, params, settings, sign, submit, spent };
}
