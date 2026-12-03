import { env } from '../../config/env';
import { Decimal } from '../../utils/decimal';

// =====================================================================
// On-chain receipt verification of a payout (Calculation V5.1 INT-03, Risk V5.1 RE-20).
// The platform never signs or sends payments. After an admin saved the transaction hash this module only READS the chain
// (JSON-RPC, no private key) and checks that the transaction is a successful native USDC transfer on Arbitrum One to the trader's
// wallet for the exact net amount, with enough confirmations. Amounts are compared with six decimals (USDC has 6).
// =====================================================================

const TRANSFER_TOPIC = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';

export type ChainCheck =
  | { ok: true; confirmations: number; blockNumber: number; chainId: number; token: string; amount: string }
  | { ok: false; code: 'CHAIN_VERIFICATION_UNAVAILABLE' | 'TX_NOT_FOUND' | 'TX_FAILED' | 'TRANSFER_NOT_FOUND' | 'AMOUNT_MISMATCH' | 'RECIPIENT_MISMATCH' | 'NOT_ENOUGH_CONFIRMATIONS'; message: string; confirmations?: number };

const hexToInt = (h: string) => parseInt(h, 16);
const topicToAddress = (t: string) => `0x${t.slice(26)}`.toLowerCase();

async function rpc<T>(method: string, params: unknown[]): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8_000);
  try {
    const res = await fetch(env.ARBITRUM_RPC_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      signal: controller.signal,
    });
    const json = (await res.json()) as { result?: T; error?: { message: string } };
    if (json.error) throw new Error(json.error.message);
    return json.result as T;
  } finally {
    clearTimeout(timer);
  }
}

interface Receipt {
  status: string;
  blockNumber: string;
  logs: Array<{ address: string; topics: string[]; data: string }>;
}

export async function verifyUsdcTransfer(args: { txHash: string; toAddress: string; netAmount: Decimal }): Promise<ChainCheck> {
  if (!env.ARBITRUM_RPC_URL) return { ok: false, code: 'CHAIN_VERIFICATION_UNAVAILABLE', message: 'ARBITRUM_RPC_URL is not configured, the payout cannot be verified on-chain' };
  let receipt: Receipt | null;
  let latest: string;
  try {
    [receipt, latest] = await Promise.all([rpc<Receipt | null>('eth_getTransactionReceipt', [args.txHash]), rpc<string>('eth_blockNumber', [])]);
  } catch (err) {
    return { ok: false, code: 'CHAIN_VERIFICATION_UNAVAILABLE', message: `Chain RPC error: ${(err as Error).message}` };
  }
  if (!receipt) return { ok: false, code: 'TX_NOT_FOUND', message: 'Transaction not found on Arbitrum One yet' };
  if (receipt.status !== '0x1') return { ok: false, code: 'TX_FAILED', message: 'The transaction failed on-chain' };

  const token = env.USDC_ARBITRUM_ADDRESS.toLowerCase();
  const to = args.toAddress.toLowerCase();
  const transfers = receipt.logs.filter((l) => l.address.toLowerCase() === token && l.topics[0] === TRANSFER_TOPIC && l.topics.length >= 3);
  if (transfers.length === 0) return { ok: false, code: 'TRANSFER_NOT_FOUND', message: 'No native USDC transfer found in this transaction' };
  const toRecipient = transfers.filter((l) => topicToAddress(l.topics[2]) === to);
  if (toRecipient.length === 0) return { ok: false, code: 'RECIPIENT_MISMATCH', message: 'The USDC transfer did not go to the trader wallet' };

  // USDC has 6 decimals: compare in micro units
  const expectedMicro = args.netAmount.mul(1_000_000).toDecimalPlaces(0, Decimal.ROUND_HALF_UP);
  const match = toRecipient.find((l) => new Decimal(BigInt(l.data).toString()).eq(expectedMicro));
  if (!match) return { ok: false, code: 'AMOUNT_MISMATCH', message: `The USDC amount does not match ${args.netAmount.toFixed(6)}` };

  const blockNumber = hexToInt(receipt.blockNumber);
  const confirmations = hexToInt(latest) - blockNumber + 1;
  if (confirmations < env.PAYOUT_CONFIRMATIONS) {
    return { ok: false, code: 'NOT_ENOUGH_CONFIRMATIONS', message: `${confirmations} of ${env.PAYOUT_CONFIRMATIONS} confirmations`, confirmations };
  }
  return { ok: true, confirmations, blockNumber, chainId: env.ARBITRUM_CHAIN_ID, token: env.USDC_ARBITRUM_ADDRESS, amount: args.netAmount.toFixed(6) };
}
