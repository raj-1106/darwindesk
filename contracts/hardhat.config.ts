import "dotenv/config";
import hardhatToolboxViemPlugin from "@nomicfoundation/hardhat-toolbox-viem";
import { configVariable, defineConfig } from "hardhat/config";

const solcSettings = {
  evmVersion: "cancun",
  viaIR: true,
  optimizer: { enabled: true, runs: 200 },
};

export default defineConfig({
  plugins: [hardhatToolboxViemPlugin],
  solidity: {
    npmFilesToBuild: [
      "@uniswap/v4-periphery/lib/v4-core/src/PoolManager.sol",
      "@uniswap/v4-periphery/lib/v4-core/src/test/PoolSwapTest.sol",
      "@uniswap/v4-periphery/lib/v4-core/src/test/PoolModifyLiquidityTest.sol",
    ],
    profiles: {
      default: { version: "0.8.26", settings: solcSettings },
      production: { version: "0.8.26", settings: solcSettings },
    },
  },
  verify: {
    etherscan: { apiKey: configVariable("ETHERSCAN_API_KEY") },
  },
  networks: {
    hardhatMainnet: { type: "edr-simulated", chainType: "l1", allowUnlimitedContractSize: true },
    sepolia: {
      type: "http",
      chainType: "l1",
      url: configVariable("SEPOLIA_RPC_URL"),
      accounts: [configVariable("DEPLOYER_PRIVATE_KEY")],
    },
  },
});
