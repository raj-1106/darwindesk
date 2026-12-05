export interface IUniswapHookAdapter {
  setAgentPolicy(agent: `0x${string}`, ensNode: `0x${string}`, maxSwap: bigint, dailyLimit: bigint): Promise<`0x${string}`>;
  pruneAgent(agent: `0x${string}`): Promise<`0x${string}`>;
  executeGuardedSwap(agent: `0x${string}`, zeroForOne: boolean, amountSpecified: bigint): Promise<{ txHash: `0x${string}`; allowed: boolean; revertReason?: string }>;
}
