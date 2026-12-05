// Prints addresses only: hook in .env, its owner(), and the wallet your key controls.
import "dotenv/config";
import { network } from "hardhat";
import { getAddress } from "viem";

const { viem } = await network.create("sepolia");
const [me] = await viem.getWalletClients();
const hook = await viem.getContractAt("AgentGuardHook", getAddress(process.env.AGENT_GUARD_HOOK_ADDRESS!));
console.log("hook   :", hook.address);
console.log("owner():", await hook.read.owner());
console.log("signer :", me.account.address);
