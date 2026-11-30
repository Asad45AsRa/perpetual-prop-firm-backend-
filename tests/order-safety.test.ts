import Decimal from 'decimal.js';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Tx } from '../src/config/prisma';
import { ApiError } from '../src/utils/api-error';

// The engine and the settings are replaced, so the guard is tested on its own (no database, no live prices)
vi.mock('../src/modules/trading/order-engine', () => ({ lockAccount: vi.fn(async () => undefined) }));
const settings = { duplicateOrderWindowMs: 1500 as number };
vi.mock('../src/modules/settings/settings.service', () => ({ getSetting: vi.fn(async () => settings) }));

import { lockAccount } from '../src/modules/trading/order-engine';
import { assertOrderSafety, shapeOfParams } from '../src/modules/trading/order-safety';
import type { OrderParams } from '../src/modules/trading/order-engine';

const d = (v: Decimal.Value) => new Decimal(v);

const params = (over: Partial<OrderParams> = {}): OrderParams => ({
  accountId: 'acc-1',
  symbol: 'BTC',
  side: 'BUY',
  type: 'MARKET',
  size: d('0.1'),
  leverage: 10,
  reduceOnly: false,
  clientOrderId: 'key-1',
  ...over,
});

// A stored order row as the database returns it (plus the market symbol)
const row = (over: Record<string, unknown> = {}) => ({
  id: 'ord-1',
  accountId: 'acc-1',
  createdAt: new Date(),
  market: { symbol: 'BTC' },
  side: 'BUY',
  type: 'MARKET',
  size: d('0.1'),
  limitPrice: null,
  triggerPrice: null,
  reduceOnly: false,
  postOnly: false,
  closePosition: false,
  ...over,
});

function fakeTx(opts: { byKey?: ReturnType<typeof row> | null; recent?: ReturnType<typeof row>[] } = {}) {
  const findUnique = vi.fn(async () => opts.byKey ?? null);
  const findMany = vi.fn(async () => opts.recent ?? []);
  return { tx: { order: { findUnique, findMany } } as unknown as Tx, findUnique, findMany };
}

const catchError = async (fn: () => Promise<unknown>): Promise<ApiError> => {
  try {
    await fn();
  } catch (err) {
    return err as ApiError;
  }
  throw new Error('expected the call to throw');
};

beforeEach(() => {
  settings.duplicateOrderWindowMs = 1500;
  vi.mocked(lockAccount).mockClear();
});

describe('assertOrderSafety: idempotency key reuse', () => {
  it('locks the account first', async () => {
    const { tx } = fakeTx();
    await assertOrderSafety(tx, params(), { guardDuplicates: false });
    expect(lockAccount).toHaveBeenCalledWith(tx, 'acc-1');
  });

  it('a new key passes', async () => {
    const { tx, findMany } = fakeTx();
    await expect(assertOrderSafety(tx, params(), { guardDuplicates: false })).resolves.toBeUndefined();
    expect(findMany).not.toHaveBeenCalled();
  });

  it('a genuine retry (same key, same order) passes and skips the duplicate check', async () => {
    const { tx, findMany } = fakeTx({ byKey: row(), recent: [row()] });
    await expect(assertOrderSafety(tx, params(), { guardDuplicates: true })).resolves.toBeUndefined();
    expect(findMany).not.toHaveBeenCalled();
  });

  it('the same key with a different order is refused with 409 and the differing fields', async () => {
    const { tx } = fakeTx({ byKey: row() });
    const err = await catchError(() => assertOrderSafety(tx, params({ size: d('0.5'), side: 'SELL' }), { guardDuplicates: false }));
    expect(err).toBeInstanceOf(ApiError);
    expect(err.statusCode).toBe(409);
    expect(err.code).toBe('IDEMPOTENCY_KEY_REUSED');
    expect(err.details).toMatchObject({ orderId: 'ord-1', differingFields: ['side', 'size'] });
  });

  it('a take-profit retry matches its stored reduce-only form', async () => {
    const stored = row({ side: 'SELL', type: 'TAKE_PROFIT', size: d('0.1'), triggerPrice: d('70000'), reduceOnly: true });
    const { tx } = fakeTx({ byKey: stored });
    const retry = params({ side: 'SELL', type: 'TAKE_PROFIT', triggerPrice: d('70000'), reduceOnly: false });
    await expect(assertOrderSafety(tx, retry, { guardDuplicates: false })).resolves.toBeUndefined();
  });

  it('a reduce-only retry still matches when the engine capped the stored size', async () => {
    const stored = row({ side: 'SELL', size: d('0.5'), reduceOnly: true });
    const { tx } = fakeTx({ byKey: stored });
    await expect(assertOrderSafety(tx, params({ side: 'SELL', size: d('0.8'), reduceOnly: true }), { guardDuplicates: false })).resolves.toBeUndefined();
  });

  it('no key, no lookup by key', async () => {
    const { tx, findUnique } = fakeTx();
    await assertOrderSafety(tx, params({ clientOrderId: undefined }), { guardDuplicates: false });
    expect(findUnique).not.toHaveBeenCalled();
  });
});

describe('assertOrderSafety: duplicate order burst', () => {
  it('refuses an identical new order inside the window and tells when to retry', async () => {
    const { tx } = fakeTx({ recent: [row({ id: 'ord-0', createdAt: new Date(Date.now() - 300) })] });
    const err = await catchError(() => assertOrderSafety(tx, params({ clientOrderId: 'key-2' }), { guardDuplicates: true }));
    expect(err.statusCode).toBe(422);
    expect(err.code).toBe('DUPLICATE_ORDER');
    const details = err.details as { duplicateOfOrderId: string; windowMs: number; retryAfterMs: number };
    expect(details.duplicateOfOrderId).toBe('ord-0');
    expect(details.windowMs).toBe(1500);
    expect(details.retryAfterMs).toBeGreaterThan(1000);
    expect(details.retryAfterMs).toBeLessThanOrEqual(1200);
  });

  it('lets a different order through', async () => {
    const { tx } = fakeTx({ recent: [row({ createdAt: new Date(Date.now() - 300), size: d('0.2') })] });
    await expect(assertOrderSafety(tx, params({ clientOrderId: 'key-2' }), { guardDuplicates: true })).resolves.toBeUndefined();
  });

  it('is off for internal callers (guardDuplicates false)', async () => {
    const { tx, findMany } = fakeTx({ recent: [row()] });
    await expect(assertOrderSafety(tx, params({ clientOrderId: 'key-2' }), { guardDuplicates: false })).resolves.toBeUndefined();
    expect(findMany).not.toHaveBeenCalled();
  });

  it('is off when the admin window is 0', async () => {
    settings.duplicateOrderWindowMs = 0;
    const { tx, findMany } = fakeTx({ recent: [row()] });
    await expect(assertOrderSafety(tx, params({ clientOrderId: 'key-2' }), { guardDuplicates: true })).resolves.toBeUndefined();
    expect(findMany).not.toHaveBeenCalled();
  });

  it('does not apply to reduce-only orders, exits or a replacement of a working order', async () => {
    const { tx, findMany } = fakeTx({ recent: [row()] });
    await assertOrderSafety(tx, params({ clientOrderId: 'k2', reduceOnly: true }), { guardDuplicates: true });
    await assertOrderSafety(tx, params({ clientOrderId: 'k3', type: 'STOP_LOSS', triggerPrice: d('1'), reduceOnly: false }), { guardDuplicates: true });
    await assertOrderSafety(tx, params({ clientOrderId: 'k4', replaceOrderId: 'old-order' }), { guardDuplicates: true });
    expect(findMany).not.toHaveBeenCalled();
  });

  it('asks the database only for orders that count (not cancelled or rejected ones)', async () => {
    const { tx, findMany } = fakeTx();
    await assertOrderSafety(tx, params({ clientOrderId: 'key-2' }), { guardDuplicates: true });
    const where = (findMany.mock.calls[0] as unknown as [{ where: Record<string, unknown> }])[0].where;
    expect(where).toMatchObject({ accountId: 'acc-1', reduceOnly: false, status: { in: ['NEW', 'PARTIALLY_FILLED', 'FILLED'] }, market: { symbol: 'BTC' } });
  });
});

describe('shapeOfParams', () => {
  it('upper-cases the symbol and stores exits as reduce-only', () => {
    const s = shapeOfParams(params({ symbol: 'eth', type: 'TAKE_PROFIT', reduceOnly: false }));
    expect(s.symbol).toBe('ETH');
    expect(s.reduceOnly).toBe(true);
  });
});
