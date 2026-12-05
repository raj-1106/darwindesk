import type { ResolvedEnsAgentProfile } from "../types.ts";

export interface IEnsAdapter {
  mintSubname(parent: string, label: string, agentEvm: `0x${string}`): Promise<{ txHash: `0x${string}`; ensName: string }>;
  grantRecordEditRole(ensName: string, agentEvm: `0x${string}`): Promise<{ txHash: `0x${string}` }>;
  setAgentRecords(ensName: string, records: Record<string, string>, signerKey: `0x${string}`): Promise<{ txHash: `0x${string}` }>;
  resolveAgentProfile(ensName: string): Promise<ResolvedEnsAgentProfile>;
  pruneSubname(ensName: string): Promise<{ txHash: `0x${string}` }>;
}
