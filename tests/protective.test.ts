import Decimal from 'decimal.js';
import { describe, expect, it } from 'vitest';
import { backstopFee, backstopPendingAlert, nextForcedAttemptOffsetMs, residualQty, selectBackstopReference } from '../src/modules/trading/engine/forced-close';
import { estimateLiquidationPrice } from '../src/modules/trading/engine/liquidation';
import { buttonQty, exceedsCapacity, marginCapNotional, maxOpeningNotional, maxQtyOf } from '../src/modules/trading/engine/capacity';
import { permittedExitQty, previewExit, protectiveSchedule, protectiveTriggered, remainingExitQty, resolveOco, validateBracketLeg } from '../src/modules/trading/engine/protective';

const D = (v: string | number) => new Decimal(v);

describe('TP/SL trigger direction (TE-14)', () => {
  it('long TP up, long SL down, short TP down, short SL up', () => {
    expect(protectiveTriggered('TAKE_PROFIT', 'LONG', D(62000), D(62000))).toBe(true);
    expect(protectiveTriggered('TAKE_PROFIT', 'LONG', D(62000), D('61999.99'))).toBe(false);
    expect(protectiveTriggered('STOP_LOSS', 'LONG', D(59000), D(59000))).toBe(true);
    expect(protectiveTriggered('TAKE_PROFIT', 'SHORT', D(58000), D(58000))).toBe(true);
    expect(protectiveTriggered('STOP_LOSS', 'SHORT', D(61000), D('61000.5'))).toBe(true);
    expect(protectiveTriggered('STOP_LOSS', 'SHORT', D(61000), D(60999))).toBe(false);
  });
  it('validates the bracket direction against the reference price', () => {
    expect(validateBracketLeg('TAKE_PROFIT', 'LONG', { type: 'LIMIT', trigger: D(62000), limit: D(61900) }, D(60000))).toEqual([]);
    expect(validateBracketLeg('STOP_LOSS', 'LONG', { type: 'MARKET', trigger: D(61000) }, D(60000))).toContain('SL_DIRECTION_INVALID');
    expect(validateBracketLeg('TAKE_PROFIT', 'SHORT', { type: 'LIMIT', trigger: D(58000) }, D(60000))).toContain('LIMIT_REQUIRED');
    expect(validateBracketLeg('TAKE_PROFIT', 'SHORT', { type: 'MARKET', trigger: D(58000), limit: D(58100) }, D(60000))).toContain('LIMIT_NOT_ALLOWED_FOR_MARKET');
  });
});

describe('exit quantity and OCO (TE-19)', () => {
  it('PermittedExitQty never exceeds the live position', () => {
    expect(permittedExitQty(D(2), D(1.2)).toFixed()).toBe('1.2');
    expect(permittedExitQty(D(2), D(2), D(0.8)).toFixed()).toBe('1.2');
    expect(permittedExitQty(D(1), D(0)).toFixed()).toBe('0');
  });
  it('2 BTC exit filled 0.8 + 0.5 + 0.4 + 0.3 leaves no residual', () => {
    expect(remainingExitQty(D(2), [D(0.8), D(0.5), D(0.4), D(0.3)]).toFixed()).toBe('0');
    expect(remainingExitQty(D(2), [D(0.8)]).toFixed()).toBe('1.2');
  });
  it('SL wins when both trigger on the same event, otherwise the first sequence wins', () => {
    const same = resolveOco([{ id: 'tp', kind: 'TAKE_PROFIT', triggerSeq: 5 }, { id: 'sl', kind: 'STOP_LOSS', triggerSeq: 5 }]);
    expect(same.winner?.id).toBe('sl');
    expect(same.cancel).toEqual(['tp']);
    const earlier = resolveOco([{ id: 'sl', kind: 'STOP_LOSS', triggerSeq: 9 }, { id: 'tp', kind: 'TAKE_PROFIT', triggerSeq: 4 }]);
    expect(earlier.winner?.id).toBe('tp');
  });
});

describe('protective retry schedule (TE-17)', () => {
  const t0 = 1_000_000;
  it('first three attempts at 0 / 500 / 1000 ms', () => {
    expect(protectiveSchedule({ triggeredAtMs: t0, attempts: 0, lastAttemptAtMs: null, nowMs: t0 }).due).toBe(true);
    expect(protectiveSchedule({ triggeredAtMs: t0, attempts: 1, lastAttemptAtMs: t0, nowMs: t0 + 499 }).due).toBe(false);
    expect(protectiveSchedule({ triggeredAtMs: t0, attempts: 1, lastAttemptAtMs: t0, nowMs: t0 + 500 }).due).toBe(true);
    expect(protectiveSchedule({ triggeredAtMs: t0, attempts: 2, lastAttemptAtMs: t0 + 500, nowMs: t0 + 1000 }).due).toBe(true);
  });
  it('then at most once per second, and pending after 30 s with a 5 s throttle', () => {
    const s = protectiveSchedule({ triggeredAtMs: t0, attempts: 3, lastAttemptAtMs: t0 + 1000, nowMs: t0 + 1500 });
    expect(s.phase).toBe('THROTTLED');
    expect(s.due).toBe(false);
    const p = protectiveSchedule({ triggeredAtMs: t0, attempts: 33, lastAttemptAtMs: t0 + 30_000, nowMs: t0 + 32_000 });
    expect(p.phase).toBe('PENDING');
    expect(p.pending).toBe(true);
    expect(p.due).toBe(false);
    expect(protectiveSchedule({ triggeredAtMs: t0, attempts: 33, lastAttemptAtMs: t0 + 30_000, nowMs: t0 + 35_000 }).due).toBe(true);
  });
});

describe('exit P&L preview (V52-UI-038..040)', () => {
  it('long 0.5 BTC entry 60k, TP 62k: gross +1000, fee 12.40, net 987.60', () => {
    const p = previewExit('LONG', D(60000), D(62000), D('0.5'), '0.0004');
    expect([p.gross.toFixed(), p.fee.toFixed(), p.incrementalNet.toFixed()]).toEqual(['1000', '12.4', '987.6']);
  });
  it('long SL limit 58.9k: gross -550, fee 11.78, net -561.78', () => {
    const p = previewExit('LONG', D(60000), D(58900), D('0.5'), '0.0004');
    expect([p.gross.toFixed(), p.fee.toFixed(), p.incrementalNet.toFixed()]).toEqual(['-550', '11.78', '-561.78']);
  });
  it('short 0.5 BTC entry 60k, TP max buy 58.1k: gross +950, fee 11.62, net 938.38', () => {
    const p = previewExit('SHORT', D(60000), D(58100), D('0.5'), '0.0004');
    expect([p.gross.toFixed(), p.fee.toFixed(), p.incrementalNet.toFixed()]).toEqual(['950', '11.62', '938.38']);
  });
});

describe('forced close and backstop (RE-15, RE-16, TE-21, TE-22)', () => {
  it('residual of 1 BTC after 0.4 + 0.3 + 0.2 is 0.1', () => {
    expect(residualQty(D(1), [D(0.4), D(0.3), D(0.2)]).toFixed()).toBe('0.1');
    expect(nextForcedAttemptOffsetMs(0)).toBe(0);
    expect(nextForcedAttemptOffsetMs(2)).toBe(1000);
    expect(nextForcedAttemptOffsetMs(3)).toBeNull();
  });
  it('Mark 60000, Oracle 60050, Mid 60030 all fresh: settle at the Mark', () => {
    const r = selectBackstopReference({ mark: D(60000), markAgeMs: 100, oracle: D(60050), oracleAgeMs: 100, mid: D(60030), midAgeMs: 100 });
    expect(r.ok).toBe(true);
    if (r.ok) expect([r.source, r.price.toFixed()]).toEqual(['MARK', '60000']);
  });
  it('Mark 60000 but Mid 62000: BACKSTOP_REFERENCE_PENDING', () => {
    const r = selectBackstopReference({ mark: D(60000), markAgeMs: 100, oracle: null, oracleAgeMs: null, mid: D(62000), midAgeMs: 100 });
    expect(r.ok).toBe(false);
  });
  it('a stale Mark falls back to the Oracle only when Oracle and Mid agree within 0.5 percent', () => {
    const ok = selectBackstopReference({ mark: D(60000), markAgeMs: 5001, oracle: D(60050), oracleAgeMs: 100, mid: D(60030), midAgeMs: 100 });
    expect(ok.ok).toBe(true);
    if (ok.ok) expect([ok.source, ok.price.toFixed()]).toEqual(['ORACLE', '60050']);
    const bad = selectBackstopReference({ mark: null, markAgeMs: null, oracle: D(60050), oracleAgeMs: 100, mid: D(61000), midAgeMs: 100 });
    expect(bad.ok).toBe(false);
  });
  it('Mark alone without any fresh corroborator is not enough; a stale BBO is not a corroborator', () => {
    expect(selectBackstopReference({ mark: D(60000), markAgeMs: 100, oracle: null, oracleAgeMs: null, mid: D(60000), midAgeMs: 2001 }).ok).toBe(false);
  });
  it('$5000 residual costs a $2 fee, pending alerts at 10 s and 60 s', () => {
    expect(backstopFee(D('0.1'), D(50000), '0.0004').toFixed()).toBe('2');
    expect(backstopPendingAlert(9_999)).toBe('NONE');
    expect(backstopPendingAlert(10_000)).toBe('WARNING');
    expect(backstopPendingAlert(60_000)).toBe('CRITICAL');
  });
});

describe('capacity and buttons (V52-UI-002..008)', () => {
  it('0.80376 BTC with lot step 0.00001 => 25 / 50 / 75 / 100 percent', () => {
    const max = D('0.80376');
    expect(buttonQty(max, 0.25, '0.00001').toFixed()).toBe('0.20094');
    expect(buttonQty(max, 0.5, '0.00001').toFixed()).toBe('0.40188');
    expect(buttonQty(max, 0.75, '0.00001').toFixed()).toBe('0.60282');
    expect(buttonQty(max, 1, '0.00001').toFixed()).toBe('0.80376');
    expect(exceedsCapacity(D('0.9'), max)).toBe(true);
  });
  it('a breached account has zero actionable capacity although free margin is positive', () => {
    const c = maxOpeningNotional({ freeMargin: D(4746.44), leverage: 10, feeRate: '0.0004', exposureRoom: D(100000), symbolRoom: null, depthCap: D(50000), accountActionable: false });
    expect(c.maxNotional.toFixed()).toBe('0');
    expect(c.theoreticalNotional.gt(0)).toBe(true);
  });
  it('the 10 percent depth cap wins when it is smaller than the margin cap', () => {
    const c = maxOpeningNotional({ freeMargin: D(10996), leverage: 10, feeRate: '0.0004', exposureRoom: D(120000), symbolRoom: null, depthCap: D(20000), accountActionable: true });
    expect(c.binding).toBe('ENTRY_LIQUIDITY_10PCT');
    expect(c.maxNotional.toFixed()).toBe('20000');
  });
  it('missing depth samples block opening; NMargin = FM / (1/L + fee)', () => {
    const c = maxOpeningNotional({ freeMargin: D(1000), leverage: 10, feeRate: '0.0004', exposureRoom: D(1e9), symbolRoom: null, depthCap: null, accountActionable: true });
    expect(c.maxNotional.toFixed()).toBe('0');
    expect(marginCapNotional(D(1000), 10, '0.0004').toFixed(2)).toBe('9960.16');
    expect(maxQtyOf(D(9960.16), D(60000), '0.00001').toFixed()).toBe('0.166');
  });
});

describe('conditional liquidation estimate (CE-09)', () => {
  it('long BTC solves the portfolio equation and is labelled approximate', () => {
    // balance 12000, long 1 BTC @ 60000, symbol max leverage 10 => m = 0.05. P = (q e - C)/(q (1-m)) = (60000-12000)/0.95
    const est = estimateLiquidationPrice({
      balance: D(12000),
      liabilities: D(0),
      legs: [{ marketKey: 'BTC', side: 'LONG', size: D(1), entryPrice: D(60000), mark: D(60000), maxLeverage: 10 }],
      marketKey: 'BTC',
    });
    expect(est.status).toBe('APPROXIMATE');
    expect(est.price?.toFixed(2)).toBe('50526.32');
  });
  it('returns unavailable (no invented price) with pending orders or no position', () => {
    expect(estimateLiquidationPrice({ balance: D(1), liabilities: D(0), legs: [], marketKey: 'BTC' }).price).toBeNull();
    const withOrders = estimateLiquidationPrice({
      balance: D(12000),
      liabilities: D(0),
      legs: [{ marketKey: 'BTC', side: 'LONG', size: D(1), entryPrice: D(60000), mark: D(60000), maxLeverage: 10 }],
      marketKey: 'BTC',
      hasPendingOrders: true,
    });
    expect(withOrders.status).toBe('UNAVAILABLE');
  });
});
