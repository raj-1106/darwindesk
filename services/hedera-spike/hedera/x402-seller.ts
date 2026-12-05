// GUARDED. Minimal x402 v2 seller on hedera:testnet using Blocky402 as facilitator. The middleware emits the
// 402 + PAYMENT-REQUIRED header, reads PAYMENT-SIGNATURE, and calls facilitator /verify then /settle.
// Follows: https://blocky402.com/docs/examples/ ("Resource server") and the POC's packages/service/src/server.ts.
// Settlement moves real (testnet) funds when a buyer pays, so the server only starts with CONFIRM_LIVE=yes.
import express from 'express';
import { paymentMiddleware } from '@x402/express';
import { HTTPFacilitatorClient, x402ResourceServer } from '@x402/core/server';
import { ExactHederaScheme } from '@x402/hedera/exact/server';
import { requireLive } from './guard.ts';

requireLive();
const payTo = process.env.HEDERA_PAY_TO; // seller account, must have USDC associated
if (!payTo) {
  console.error('HEDERA_PAY_TO required');
  process.exit(1);
}

const facilitator = new HTTPFacilitatorClient({ url: process.env.FACILITATOR_URL ?? 'https://api.testnet.blocky402.com' });
const server = new x402ResourceServer(facilitator).register('hedera:*', new ExactHederaScheme({}));

const app = express();
app.use(
  paymentMiddleware(
    {
      'GET /api/x402/risk-quote': {
        accepts: { scheme: 'exact', network: 'hedera:testnet', payTo, price: '$0.02' }, // USDC 0.0.429274 (default asset)
        description: 'risk quote',
        mimeType: 'application/json',
      },
    },
    server,
  ),
);
app.get('/api/x402/risk-quote', (_req, res) => res.json({ riskScore: 42 }));
app.listen(4021, () => console.log('seller on :4021'));
