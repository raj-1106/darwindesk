// Explorer links. Topic URL shape is from the verified create-topic script; the transaction URL shape is UNVERIFIED.
export const hashscanTopicUrl = (network: string, topicId: string) => `https://hashscan.io/${network}/topic/${topicId}`;

export interface TxLink { url: string; network: string }
export function txLink(txRef: string, o: { hederaNetwork: string; evmExplorer: string; evmNetwork: string }): TxLink | null {
  if (/^0x[0-9a-fA-F]{64}$/.test(txRef)) return { url: `${o.evmExplorer}/tx/${txRef}`, network: `evm:${o.evmNetwork}` };
  const m = /^(\d+\.\d+\.\d+)@(\d+)\.(\d+)$/.exec(txRef);
  if (m) return { url: `https://hashscan.io/${o.hederaNetwork}/transaction/${m[1]}-${m[2]}-${m[3]}`, network: `hedera:${o.hederaNetwork}` };
  return null; // synthetic refs such as decision:<tx> have no explorer page
}
