// GUARDED. Pays a 402 URL on hedera:testnet with USDC (default) or HBAR (opt-in), after USDC association.
// Follows: https://blocky402.com/docs/examples/ ("Client") and POC packages/agent/src/x402-client.ts.
// Env: HEDERA_OPERATOR_ID/KEY = payer account; TARGET_URL; ASSET=usdc|hbar.
import { wrapFetchWithPayment, x402Client } from '@x402/fetch';
import { ExactHederaScheme } from '@x402/hedera/exact/client';
import { createClientHederaSigner } from '@x402/hedera';
import { Client, PrivateKey, TokenAssociateTransaction } from '@hiero-ledger/sdk';
import { requireLive } from './guard.ts';

const { operatorId, operatorKey } = requireLive();
const url = process.env.TARGET_URL;
if (!url) {
  console.error('TARGET_URL required');
  process.exit(1);
}
const key = PrivateKey.fromStringECDSA(operatorKey);
const hbar = process.env.ASSET === 'hbar';

if (!hbar) {
  // HBAR needs no association; USDC does. Already-associated is a normal failure, so tolerate it.
  const c = Client.forTestnet().setOperator(operatorId, key);
  try {
    await (await new TokenAssociateTransaction().setAccountId(operatorId).setTokenIds(['0.0.429274']).execute(c)).getReceipt(c);
  } catch (e) {
    console.log('associate skipped:', (e as Error).message.slice(0, 80));
  } finally {
    c.close();
  }
}

const signer = createClientHederaSigner(operatorId, key, { network: 'hedera:testnet' });
const client = new x402Client().register('hedera:*', new ExactHederaScheme(signer));
if (hbar) {
  // HBAR is not a default asset: the client refuses it unless opted in (blocky402 docs, Client section).
  client.setSpendControls({ allowedAssets: [{ network: 'hedera:testnet', asset: '0.0.0', maxAmountPerPayment: '10000000' }] });
}

const res = await wrapFetchWithPayment(fetch, client)(url);
console.log(res.status, await res.text(), 'PAYMENT-RESPONSE:', res.headers.get('PAYMENT-RESPONSE'));
