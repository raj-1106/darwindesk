// GUARDED WRITE (testnet). Swap 1 HBAR -> USDC(0.0.5449) via SaucerSwap V2 SwapRouter 0.0.1414040 (fee 3000 pool 0.0.9283328).
// Follows: https://docs.saucerswap.finance/developerx/contract-deployments and the SaucerSwap V2 swap docs.
// UNVERIFIED, never executed: multicall([exactInputSingle, refundETH]) with payable HBAR value and WHBAR path.
// Prereq: operator associated with 0.0.5449. Set MIN_OUT from saucerswap-quote.ts less slippage (zero refused).
import { Client, ContractExecuteTransaction, ContractId, Hbar, PrivateKey } from '@hashgraph/sdk';
import { encodeFunctionData, parseAbi } from 'viem';
import { requireLive } from './guard.ts';

const { operatorId, operatorKey } = requireLive();
const toEvm = (id: string) => `0x${BigInt(id.split('.')[2]).toString(16).padStart(40, '0')}` as const;
const abi = parseAbi([
  'function exactInputSingle((address tokenIn,address tokenOut,uint24 fee,address recipient,uint256 deadline,uint256 amountIn,uint256 amountOutMinimum,uint160 sqrtPriceLimitX96)) payable returns (uint256)',
  'function refundETH() payable',
  'function multicall(bytes[]) payable returns (bytes[])',
]);
const amountIn = 100_000_000n; // 1 HBAR in tinybars
const minOut = BigInt(process.env.MIN_OUT ?? '0');
if (minOut === 0n) {
  console.error('Set MIN_OUT (base units); refusing zero.');
  process.exit(1);
}
const swap = encodeFunctionData({
  abi,
  functionName: 'exactInputSingle',
  args: [{
    tokenIn: toEvm('0.0.15058'),
    tokenOut: toEvm('0.0.5449'),
    fee: 3000,
    recipient: toEvm(operatorId), // long-zero form; fine for accounts without an EVM alias
    deadline: BigInt(Math.floor(Date.now() / 1000) + 300),
    amountIn,
    amountOutMinimum: minOut,
    sqrtPriceLimitX96: 0n,
  }],
});
const data = encodeFunctionData({ abi, functionName: 'multicall', args: [[swap, encodeFunctionData({ abi, functionName: 'refundETH' })]] });

const client = Client.forTestnet().setOperator(operatorId, PrivateKey.fromStringECDSA(operatorKey));
try {
  const tx = await new ContractExecuteTransaction()
    .setContractId(ContractId.fromString('0.0.1414040'))
    .setGas(400_000)
    .setPayableAmount(Hbar.fromTinybars(amountIn.toString()))
    .setFunctionParameters(Buffer.from(data.slice(2), 'hex'))
    .execute(client);
  console.log('swap status', (await tx.getReceipt(client)).status.toString(), tx.transactionId.toString());
} catch (e) {
  console.error('failed:', (e as Error).message);
  process.exitCode = 1;
} finally {
  client.close();
}
