// GUARDED WRITE. Creates an HCS topic with a SUBMIT KEY (only the key holder can publish) on testnet.
// Follows: https://docs.hedera.com/native/consensus/create-topic (TopicCreateTransaction, setSubmitKey)
import { Client, PrivateKey, TopicCreateTransaction } from '@hashgraph/sdk';
import { requireLive } from './guard.ts';

const { operatorId, operatorKey } = requireLive();
const key = PrivateKey.fromStringECDSA(operatorKey);
const client = Client.forTestnet().setOperator(operatorId, key);
try {
  const receipt = await (
    await new TopicCreateTransaction()
      .setTopicMemo('darwindesk ledger')
      .setSubmitKey(key.publicKey)
      .setAdminKey(key.publicKey)
      .execute(client)
  ).getReceipt(client);
  console.log('topic', receipt.topicId?.toString(), '-> https://hashscan.io/testnet/topic/' + receipt.topicId);
} catch (e) {
  console.error('failed:', (e as Error).message);
  process.exitCode = 1;
} finally {
  client.close();
}
