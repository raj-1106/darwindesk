// Mines a CREATE2 salt and deploys AgentGuardHook via the deterministic deployer.
// Usage: POOL_MANAGER_ADDRESS=0x... npx hardhat run scripts/deployHook.ts --network sepolia
import "dotenv/config";
import { artifacts, network } from "hardhat";
import {
  type Address,
  type Hex,
  concat,
  encodeAbiParameters,
  getAddress,
  getContractAddress,
  isAddress,
  keccak256,
} from "viem";

const CREATE2_DEPLOYER: Address = "0x4e59b44847b379578588920cA78FbF26c0B4956C";
const HOOK_FLAGS = 0xc0n; // BEFORE_SWAP (1<<7) | AFTER_SWAP (1<<6)
const FLAG_MASK = 0x3fffn;
const SEPOLIA_CHAIN_ID = 11155111;

function requireAddress(name: string): Address {
  const v = process.env[name];
  if (!v || !isAddress(v)) throw new Error(`${name} must be set to a valid address (see .env.example)`);
  return getAddress(v);
}

const { viem } = await network.create("sepolia");
const publicClient = await viem.getPublicClient();
const [deployer] = await viem.getWalletClients();

const chainId = await publicClient.getChainId();
if (chainId !== SEPOLIA_CHAIN_ID) throw new Error(`Expected chain ${SEPOLIA_CHAIN_ID}, got ${chainId}`);

const poolManager = requireAddress("POOL_MANAGER_ADDRESS");
const owner = process.env.HOOK_OWNER ? requireAddress("HOOK_OWNER") : deployer.account.address;
const maxTickDelta = Number(process.env.MAX_TICK_DELTA ?? 200);
const volWindow = BigInt(process.env.VOLATILITY_WINDOW_SEC ?? 300);

if ((await publicClient.getCode({ address: poolManager })) === undefined) {
  throw new Error(`No contract at POOL_MANAGER_ADDRESS ${poolManager} on chain ${chainId}`);
}
if ((await publicClient.getCode({ address: CREATE2_DEPLOYER })) === undefined) {
  throw new Error(`CREATE2 deployer ${CREATE2_DEPLOYER} not deployed on chain ${chainId}`);
}

const artifact = await artifacts.readArtifact("AgentGuardHook");
const args = encodeAbiParameters(
  [{ type: "address" }, { type: "address" }, { type: "int24" }, { type: "uint64" }],
  [poolManager, owner, maxTickDelta, volWindow],
);
const initCode = concat([artifact.bytecode as Hex, args]);
const initHash = keccak256(initCode);

let salt: Hex = "0x";
let hookAddress: Address = "0x";
for (let i = 0n; ; i++) {
  salt = `0x${i.toString(16).padStart(64, "0")}`;
  hookAddress = getContractAddress({ opcode: "CREATE2", from: CREATE2_DEPLOYER, salt, bytecodeHash: initHash });
  if ((BigInt(hookAddress) & FLAG_MASK) === HOOK_FLAGS) break;
}
console.log(`Mined salt ${salt} -> hook ${hookAddress}`);

if ((await publicClient.getCode({ address: hookAddress })) !== undefined) {
  console.log("Hook already deployed at this address; nothing to do.");
} else {
  const hash = await deployer.sendTransaction({ to: CREATE2_DEPLOYER, data: concat([salt, initCode]) });
  const receipt = await publicClient.waitForTransactionReceipt({ hash });
  if (receipt.status !== "success") throw new Error(`Deploy tx reverted: ${hash}`);
  if ((await publicClient.getCode({ address: hookAddress })) === undefined) {
    throw new Error(`Tx ${hash} succeeded but no code at ${hookAddress}`);
  }
  console.log(`Deployed in tx ${hash} (block ${receipt.blockNumber})`);
}

console.log(`AGENT_GUARD_HOOK_ADDRESS=${hookAddress}`);
console.log(`Etherscan: https://sepolia.etherscan.io/address/${hookAddress}`);
