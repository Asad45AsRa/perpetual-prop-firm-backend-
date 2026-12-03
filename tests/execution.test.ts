import Decimal from 'decimal.js';
import { describe, expect, it } from 'vitest';
import type { BookSnapshot } from '../src/modules/trading/engine/orderbook';
import { DepthAllocator, eligibleDepth, floorToStep, guardBound, planFullFill, planPartialFill, validateBookIntegrity, withinGuard } from '../src/modules/trading/engine/execution';
import { feeAmount } from '../src/modules/trading/engine/fees';

const D = (v: string | number) => new Decimal(v);
const book = (bids: Array<[string, string]>, asks: Array<[string, string]>, seq = 1): BookSnapshot => ({
  symbol: 'BTC',
  bids: bids.map(([p, s]) => ({ price: D(p), size: D(s) })),
  asks: asks.map(([p, s]) => ({ price: D(p), size: D(s) })),
  receivedAt: Date.now(),
  exchangeTime: null,
  seq,
});

describe('L2 VWAP (TE-02)', () => {
  it('0.2@60010 + 0.2@60020 + 0.1@60030 => 0.5 BTC, VWAP 60018, notional 30009, taker fee 12.0036', () => {
    const b = book([['60000', '5']], [['60010', '0.2'], ['60020', '0.2'], ['60030', '0.1'], ['60040', '9']]);
    const plan = planFullFill(b, 'BUY', D('0.5'));
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;
    expect(plan.vwap.toFixed()).toBe('60018');
    expect(plan.notional.toFixed()).toBe('30009');
    expect(feeAmount(plan.notional, '0.0004').toFixed()).toBe('12.0036');
    expect(plan.levels.map((l) => l.size.toFixed())).toEqual(['0.2', '0.2', '0.1']);
  });

  it('a SELL consumes the highest bids first', () => {
    const b = book([['59990', '0.3'], ['59980', '0.3']], [['60010', '5']]);
    const plan = planFullFill(b, 'SELL', D('0.5'));
    expect(plan.ok).toBe(true);
    if (plan.ok) expect(plan.levels[0].price.toFixed()).toBe('59990');
  });
});

describe('0.5 percent manual price protection (RE-10)', () => {
  const b = book([['59990', '5']], [['60010', '0.4'], ['60040', '0'], ['60350', '1']]);
  it('Mid 60000: BUY bound 60300, SELL bound 59700', () => {
    expect(guardBound('BUY', D(60000)).toFixed()).toBe('60300');
    expect(guardBound('SELL', D(60000)).toFixed()).toBe('59700');
  });
  it('BUY 0.4@60010 + 0.1@60350 is rejected although the VWAP is inside the bound', () => {
    const plan = planFullFill(b, 'BUY', D('0.5'), { manualGuard: true });
    expect(plan.ok).toBe(false);
    if (!plan.ok) {
      expect(plan.failure).toBe('PRICE_PROTECTION_EXCEEDED');
      expect(plan.offendingPrice?.toFixed()).toBe('60350');
    }
  });
  it('0.3@60010 + 0.2@60040 passes with VWAP 60022', () => {
    const ok = book([['59990', '5']], [['60010', '0.3'], ['60040', '0.2']]);
    const plan = planFullFill(ok, 'BUY', D('0.5'), { manualGuard: true });
    expect(plan.ok).toBe(true);
    if (plan.ok) expect(plan.vwap.toFixed()).toBe('60022');
  });
  it('Mid 100: ask 100.60 rejected, 100.50 allowed (equality passes)', () => {
    expect(withinGuard('BUY', D('100.60'), D(100))).toBe(false);
    expect(withinGuard('BUY', D('100.50'), D(100))).toBe(true);
    expect(withinGuard('SELL', D('99.50'), D(100))).toBe(true);
    expect(withinGuard('SELL', D('99.49'), D(100))).toBe(false);
  });
  it('only 0.4 BTC inside the guard and 0.5 requested => rejected, nothing executed', () => {
    const thin = book([['59990', '5']], [['60010', '0.4']]);
    const plan = planFullFill(thin, 'BUY', D('0.5'), { manualGuard: true });
    expect(plan.ok).toBe(false);
  });
  it('a crossed book is an invalid snapshot', () => {
    const crossed = book([['60040', '5']], [['60010', '5']]);
    expect(validateBookIntegrity(crossed)).toBe(false);
    const plan = planFullFill(crossed, 'BUY', D('0.1'), { manualGuard: true });
    expect(plan.ok).toBe(false);
    if (!plan.ok) expect(plan.failure).toBe('INVALID_MARKET_SNAPSHOT');
  });
});

describe('Limit orders are all-or-none (TE-04)', () => {
  it('$20k order against $14k qualified depth stays pending', () => {
    // 0.2333.. BTC at 60000 = $14,000 of depth, order 0.3333.. BTC = $20,000
    const b = book([['59990', '5']], [['60000', '0.2333']]);
    const plan = planFullFill(b, 'BUY', D('0.3333'), { limitPrice: D(60000) });
    expect(plan.ok).toBe(false);
    if (!plan.ok) expect(plan.failure).toBe('LIMIT_FULL_DEPTH_UNAVAILABLE');
  });
  it('every level must be at the limit or better', () => {
    const b = book([['59990', '5']], [['60000', '0.1'], ['60010', '1']]);
    expect(planFullFill(b, 'BUY', D('0.5'), { limitPrice: D(60005) }).ok).toBe(false);
    expect(planFullFill(b, 'BUY', D('0.5'), { limitPrice: D(60010) }).ok).toBe(true);
    expect(eligibleDepth(b, 'BUY', { limitPrice: D(60005) }).toFixed()).toBe('0.1');
  });
});

describe('partial slices and shared depth', () => {
  it('protective market slice takes what the book offers and reports the residual', () => {
    const b = book([['59990', '0.8'], ['59000', '9']], [['60010', '5']]);
    const part = planPartialFill(b, 'SELL', D(2), null);
    expect(part.size.toFixed()).toBe('2');
    const thin = book([['59990', '0.8']], [['60010', '5']]);
    const slice = planPartialFill(thin, 'SELL', D(2), null);
    expect(slice.size.toFixed()).toBe('0.8');
    expect(slice.residual.toFixed()).toBe('1.2');
  });
  it('two orders never claim the same simulated depth', () => {
    const b = book([['59990', '5']], [['60010', '0.5']]);
    const alloc = new DepthAllocator('BTC', b.seq);
    const first = planFullFill(alloc.remainingBook(b), 'BUY', D('0.4'), { limitPrice: D(60010) });
    expect(first.ok).toBe(true);
    if (first.ok) alloc.claim('BUY', first.levels);
    const second = planFullFill(alloc.remainingBook(b), 'BUY', D('0.4'), { limitPrice: D(60010) });
    expect(second.ok).toBe(false);
  });
  it('floorToStep rounds down', () => {
    expect(floorToStep(D('0.200949'), '0.00001').toFixed()).toBe('0.20094');
  });
});
