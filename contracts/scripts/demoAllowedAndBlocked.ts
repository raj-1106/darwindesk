// Creates a Sepolia pool on AgentGuardHook, then sends one allowed swap and one over-cap swap (mined as reverted).
// The deployer key plays both owner and agent: it signs the EIP-712 SwapAuth carried in hookData.
// Usage: npx hardhat run scripts/demoAllowedAndBlocked.ts --network sepolia
import "dotenv/config";
import { network } from "hardhat";
import { type Address, type Hex, encodeAbiParameters, getAddress, isAddress, keccak256, zeroHash } from "viem";

const SQRT_PRICE_1_1 = 79228162514264337593543950336n;
const MIN_SQRT = 4295128739n + 1n;
const E18 = 10n ** 18n;
const CAP = E18 / 10n; // maxSwapAmount 0.1 token
const DAILY = E18; // dailyLimit 1 token

const hookEnv = process.env.AGENT_GUARD_HOOK_ADDRESS;
const pmEnv = process.env.POOL_MANAGER_ADDRESS;
if (!hookEnv || !isAddress(hookEnv) || !pmEnv || !isAddress(pmEnv)) {
  throw new Error("Set AGENT_GUARD_HOOK_ADDRESS and POOL_MANAGER_ADDRESS in .env");
}
const hookAddr = getAddress(hookEnv);
const pmAddr = getAddress(pmEnv);

const { viem } = await network.create("sepolia");
const publicClient = await viem.getPublicClient();
const [me] = await viem.getWalletClients();
const agent: Address = me.account.address;
if ((await publicClient.getChainId()) !== 11155111) throw new Error("Not Sepolia");

const hook = await viem.getContractAt("AgentGuardHook", hookAddr);
if ((await hook.read.owner()).toLowerCase() !== agent.toLowerCase()) throw new Error("Deployer is not the hook owner");

const wait = async (hash: Hex) => {
  const r = await publicClient.waitForTransactionReceipt({ hash });
  if (r.status !== "success") throw new Error(`tx reverted: ${hash}`);
  return r;
};

console.log("Deploying tokens and test routers...");
const tA = await viem.deployContract("MockToken", ["GuardA", "GA"]);
const tB = await viem.deployContract("MockToken", ["GuardB", "GB"]);
const [t0, t1] = BigInt(tA.address) < BigInt(tB.address) ? [tA, tB] : [tB, tA];
const swapRouter = await viem.deployContract("PoolSwapTest", [pmAddr]);
const liqRouter = await viem.deployContract("PoolModifyLiquidityTest", [pmAddr]);

for (const t of [t0, t1]) {
  await wait(await t.write.mint([agent, 1000n * E18]));
  await wait(await t.write.approve([swapRouter.address, 2n ** 255n]));
  await wait(await t.write.approve([liqRouter.address, 2n ** 255n]));
}

const key = { currency0: t0.address, currency1: t1.address, fee: 3000, tickSpacing: 60, hooks: hookAddr };
const manager = await viem.getContractAt("PoolManager", pmAddr);
await wait(await manager.write.initialize([key, SQRT_PRICE_1_1]));
await wait(
  await liqRouter.write.modifyLiquidity([
    key,
    { tickLower: -600, tickUpper: 600, liquidityDelta: 100n * E18, salt: zeroHash },
    "0x",
  ]),
);

await wait(await hook.write.setTrustedRouter([swapRouter.address, true]));
await wait(await hook.write.setAgentPolicy([agent, keccak256("0x01"), CAP, DAILY, false]));

const poolId = keccak256(
  encodeAbiParameters(
    [{ type: "address" }, { type: "address" }, { type: "uint24" }, { type: "int24" }, { type: "address" }],
    [key.currency0, key.currency1, key.fee, key.tickSpacing, key.hooks],
  ),
);
const chainId = await publicClient.getChainId();
let nonce = BigInt(Date.now()); // unique per run; the hook only requires an unused nonce per agent
const signHookData = async (amountSpecified: bigint) => {
  const deadline = BigInt(Math.floor(Date.now() / 1000) + 240) // hook caps validity at 300s;
  const n = nonce++;
  const signature = await me.signTypedData({
    account: me.account,
    domain: { name: "AgentGuardHook", version: "1", chainId, verifyingContract: hookAddr },
    types: {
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
    },
    primaryType: "SwapAuth",
    message: { agent, router: swapRouter.address, poolId, zeroForOne: true, amountSpecified, sqrtPriceLimitX96: MIN_SQRT, nonce: n, deadline },
  });
  return encodeAbiParameters(
    [{ type: "address" }, { type: "uint256" }, { type: "uint256" }, { type: "bytes" }],
    [agent, deadline, n, signature],
  );
};
const swap = async (amount: bigint, gas?: bigint) =>
  swapRouter.write.swap(
    [
      key,
      { zeroForOne: true, amountSpecified: -amount, sqrtPriceLimitX96: MIN_SQRT },
      { takeClaims: false, settleUsingBurn: false },
      await signHookData(-amount),
    ],
    gas ? { gas } : undefined,
  );

const okHash = await swap(CAP / 10n);
const okReceipt = await publicClient.waitForTransactionReceipt({ hash: okHash });
console.log(`ALLOWED  (${okReceipt.status}): https://sepolia.etherscan.io/tx/${okHash}`);

// Explicit gas skips estimation so the reverting tx is actually mined.
const badHash = await swap(CAP * 2n, 1_500_000n);
const badReceipt = await publicClient.waitForTransactionReceipt({ hash: badHash });
console.log(`BLOCKED  (${badReceipt.status}): https://sepolia.etherscan.io/tx/${badHash}`);
if (okReceipt.status !== "success" || badReceipt.status !== "reverted") {
  throw new Error("Unexpected outcome: expected allowed=success, blocked=reverted");
}
console.log(`Pool tokens: ${t0.address} / ${t1.address}; router ${swapRouter.address}`);
