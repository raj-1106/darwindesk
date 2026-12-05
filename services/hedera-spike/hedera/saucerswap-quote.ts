// READ-ONLY. Pool lookup + quote on SaucerSwap V2 testnet via Mirror Node eth_call (POST /contracts/call).
// IDs: https://docs.saucerswap.finance/developerx/contract-deployments (Hedera testnet table)
// Mirror call API: https://docs.hedera.com/hedera/sdks-and-apis/rest-api  (POST /api/v1/contracts/call)
import { encodeFunctionData, decodeFunctionResult, parseAbi } from 'viem';

const MIRROR = process.env.MIRROR_URL ?? 'https://testnet.mirrornode.hedera.com';
const FACTORY = '0.0.1197038';
const QUOTER = '0.0.1390002';
const WHBAR = '0.0.15058';
const USDC_TOKENS = ['0.0.5449', '0.0.429274'];
const FEES = [500, 1500, 3000, 10000];

// Hedera entity id -> long-zero EVM address (valid for contracts/HTS tokens)
const toEvm = (id: string): `0x${string}` =>
  `0x${BigInt(id.split('.')[2]).toString(16).padStart(40, '0')}`;

const abi = parseAbi([
  'function getPool(address,address,uint24) view returns (address)',
  'function quoteExactInputSingle((address tokenIn,address tokenOut,uint256 amountIn,uint24 fee,uint160 sqrtPriceLimitX96)) returns (uint256 amountOut,uint160 sqrtPriceX96After,uint32 initializedTicksCrossed,uint256 gasEstimate)',
]);

async function ethCall(to: string, data: string): Promise<`0x${string}`> {
  const res = await fetch(`${MIRROR}/api/v1/contracts/call`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ block: 'latest', to: toEvm(to), data, gas: 15_000_000 }),
    signal: AbortSignal.timeout(15_000),
  });
  const j = (await res.json()) as { result?: `0x${string}`; _status?: unknown };
  if (!res.ok || !j.result) throw new Error(`mirror call ${res.status}: ${JSON.stringify(j).slice(0, 300)}`);
  return j.result;
}

const ZERO = '0x0000000000000000000000000000000000000000';
for (const usdc of USDC_TOKENS) {
  for (const fee of FEES) {
    const pool = decodeFunctionResult({ abi, functionName: 'getPool', data: await ethCall(FACTORY, encodeFunctionData({ abi, functionName: 'getPool', args: [toEvm(WHBAR), toEvm(usdc), fee] })) });
    if (pool === ZERO) { console.log(`WHBAR/${usdc} fee ${fee}: no pool`); continue; }
    console.log(`WHBAR/${usdc} fee ${fee}: pool ${pool}`);
    try {
      const data = encodeFunctionData({ abi, functionName: 'quoteExactInputSingle', args: [{ tokenIn: toEvm(WHBAR), tokenOut: toEvm(usdc), amountIn: 100_000_000n, fee, sqrtPriceLimitX96: 0n }] });
      const [out] = decodeFunctionResult({ abi, functionName: 'quoteExactInputSingle', data: await ethCall(QUOTER, data) });
      console.log(`  quote 1 HBAR -> ${out} (USDC base units, 6 dec)`);
    } catch (e) { console.log('  quote failed:', (e as Error).message); }
  }
}
