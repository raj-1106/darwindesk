// GUARDED WRITE. Submits one JSON message (<=900 bytes, under the 1024-byte chunk) to HCS_TOPIC_ID.
// Follows: https://docs.hedera.com/native/consensus/submit-message ; SDK CHUNK_SIZE=1024 (verified in @hashgraph/sdk 2.81.0).
// Read back: GET https://testnet.mirrornode.hedera.com/api/v1/topics/<id>/messages?order=desc (base64 `message`).
import { Client, PrivateKey, TopicMessageSubmitTransaction } from '@hashgraph/sdk';
import { requireLive } from './guard.ts';

const { operatorId, operatorKey } = requireLive();
const topic = process.env.HCS_TOPIC_ID;
if (!topic) {
  console.error('HCS_TOPIC_ID required');
  process.exit(1);
}
const body = process.env.HCS_MESSAGE ?? JSON.stringify({ type: 'SPIKE', ts: Date.now() });
if (Buffer.byteLength(body) > 900) {
  console.error('message exceeds 900 bytes');
  process.exit(1);
}

const client = Client.forTestnet().setOperator(operatorId, PrivateKey.fromStringECDSA(operatorKey));
try {
  const tx = await new TopicMessageSubmitTransaction().setTopicId(topic).setMessage(body).setMaxChunks(1).execute(client);
  const r = await tx.getReceipt(client);
  console.log('seq', r.topicSequenceNumber?.toString(), 'tx', tx.transactionId.toString());
} catch (e) {
  console.error('failed:', (e as Error).message);
  process.exitCode = 1;
} finally {
  client.close();
}
