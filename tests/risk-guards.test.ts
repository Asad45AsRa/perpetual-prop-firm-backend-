import Decimal from 'decimal.js';
import { describe, expect, it } from 'vitest';
import { evaluateRisk, type RiskInput } from '../src/modules/risk/risk-rules';
import {
  findBurstDuplicate,
  isSameOrder,
  levelOf,
  MAX_DUPLICATE_WINDOW_MS,
  normalizeDuplicateWindow,
  orderPayloadDiff,
  riskUsage,
  type OrderShape,
  type RecentOrder,
} from '../src/modules/risk/risk-guards';

const d = (v: Decimal.Value) => new Decimal(v);

const entry: OrderShape = {
  symbol: 'BTC',
  side: 'BUY',
  type: 'MARKET',
  size: d('0.1'),
  limitPrice: null,
  triggerPrice: null,
  reduceOnly: false,
  postOnly: false,
  closePosition: false,
};

describe('idempotency key reuse (orderPayloadDiff)', () => {
  it('an identical retry has no differences', () => {
    expect(orderPayloadDiff(entry, { ...entry })).toEqual([]);
  });

  it('symbol is compared case-insensitively', () => {
    expect(orderPayloadDiff(entry, { ...entry, symbol: 'btc' })).toEqual([]);
  });

  it('names every field that differs', () => {
    expect(orderPayloadDiff(entry, { ...entry, side: 'SELL', size: d('0.2'), type: 'LIMIT', limitPrice: d('100') })).toEqual(['side', 'type', 'limitPrice', 'size']);
    expect(orderPayloadDiff(entry, { ...entry, symbol: 'ETH' })).toEqual(['symbol']);
    expect(orderPayloadDiff(entry, { ...entry, postOnly: true })).toEqual(['postOnly']);
  });

  it('compares prices by value, not by text', () => {
    const limit: OrderShape = { ...entry, type: 'LIMIT', limitPrice: d('65000') };
    expect(orderPayloadDiff(limit, { ...limit, limitPrice: '65000.00' })).toEqual([]);
    expect(orderPayloadDiff(limit, { ...limit, limitPrice: d('65000.5') })).toEqual(['limitPrice']);
    expect(orderPayloadDiff(limit, { ...limit, limitPrice: null })).toEqual(['limitPrice']);
  });

  it('ignores the size of reduce-only and full-position orders (the engine caps it to the open position)', () => {
    const stored: OrderShape = { ...entry, side: 'SELL', reduceOnly: true, size: d('0.5') };
    expect(orderPayloadDiff(stored, { ...stored, size: d('0.8') })).toEqual([]);
    const full: OrderShape = { ...entry, side: 'SELL', reduceOnly: true, closePosition: true, size: d('0.5') };
    expect(orderPayloadDiff(full, { ...full, size: null })).toEqual([]);
  });

  it('reduce-only flag and full-position flag are still compared', () => {
    expect(orderPayloadDiff(entry, { ...entry, reduceOnly: true })).toEqual(['reduceOnly']);
    expect(orderPayloadDiff(entry, { ...entry, closePosition: true })).toEqual(['closePosition']);
  });
});

describe('duplicate order window setting', () => {
  it('off for zero, negative, missing and non-numeric values', () => {
    for (const v of [0, -5, undefined, null, 'abc', Number.NaN, Infinity]) expect(normalizeDuplicateWindow(v)).toBe(0);
  });
  it('uses a valid value and caps it', () => {
    expect(normalizeDuplicateWindow(1500)).toBe(1500);
    expect(normalizeDuplicateWindow('2000')).toBe(2000);
    expect(normalizeDuplicateWindow(1234.9)).toBe(1234);
    expect(normalizeDuplicateWindow(999_999)).toBe(MAX_DUPLICATE_WINDOW_MS);
  });
});

describe('duplicate order burst (findBurstDuplicate)', () => {
  const NOW = 1_000_000;
  const recent = (ageMs: number, over: Partial<RecentOrder> = {}): RecentOrder => ({ ...entry, id: `o-${ageMs}`, createdAtMs: NOW - ageMs, ...over });

  it('finds an identical order inside the window and says how long to wait', () => {
    const hit = findBurstDuplicate([recent(300)], entry, NOW, 1500);
    expect(hit?.order.id).toBe('o-300');
    expect(hit?.ageMs).toBe(300);
    expect(hit?.retryAfterMs).toBe(1200);
  });

  it('an order older than the window is not a duplicate (the boundary itself still is)', () => {
    expect(findBurstDuplicate([recent(1501)], entry, NOW, 1500)).toBeNull();
    expect(findBurstDuplicate([recent(1500)], entry, NOW, 1500)).not.toBeNull();
  });

  it('a different order is not a duplicate', () => {
    expect(findBurstDuplicate([recent(100, { size: d('0.2') })], entry, NOW, 1500)).toBeNull();
    expect(findBurstDuplicate([recent(100, { side: 'SELL' })], entry, NOW, 1500)).toBeNull();
    expect(findBurstDuplicate([recent(100, { type: 'LIMIT', limitPrice: d('1') })], entry, NOW, 1500)).toBeNull();
  });

  it('window zero switches the check off', () => {
    expect(findBurstDuplicate([recent(10)], entry, NOW, 0)).toBeNull();
  });

  it('returns the newest match and treats a database clock slightly ahead as "just now"', () => {
    expect(findBurstDuplicate([recent(900), recent(200)], entry, NOW, 1500)?.ageMs).toBe(200);
    const ahead = findBurstDuplicate([recent(-50)], entry, NOW, 1500);
    expect(ahead?.ageMs).toBe(0);
    expect(ahead?.retryAfterMs).toBe(1500);
  });

  it('isSameOrder compares the size as well', () => {
    expect(isSameOrder(entry, { ...entry })).toBe(true);
    expect(isSameOrder(entry, { ...entry, size: d('0.1000') })).toBe(true);
    expect(isSameOrder(entry, { ...entry, size: d('0.2') })).toBe(false);
  });
});

describe('risk usage level', () => {
  const usage = (dailyLoss: number, dailyAllowance: number, drawdown: number, drawdownLimit: number) =>
    riskUsage({ dailyLoss: d(dailyLoss), dailyAllowance: d(dailyAllowance), drawdown: d(drawdown), drawdownLimit: d(drawdownLimit) });

  it('level boundaries', () => {
    expect(levelOf(d(0))).toBe('SAFE');
    expect(levelOf(d('49.99'))).toBe('SAFE');
    expect(levelOf(d(50))).toBe('CAUTION');
    expect(levelOf(d('74.99'))).toBe('CAUTION');
    expect(levelOf(d(75))).toBe('WARNING');
    expect(levelOf(d('89.99'))).toBe('WARNING');
    expect(levelOf(d(90))).toBe('CRITICAL');
    expect(levelOf(d('99.99'))).toBe('CRITICAL');
    expect(levelOf(d(100))).toBe('BREACHED');
  });

  it('reports the rule that is closer to failing the account', () => {
    const a = usage(180, 360, 100, 720); // daily 50 percent, static 13.89 percent
    expect(a.binding).toBe('DAILY_LOSS');
    expect(a.usedPct.toFixed(2)).toBe('50.00');
    expect(a.level).toBe('CAUTION');
    const b = usage(10, 360, 650, 720); // static 90.28 percent
    expect(b.binding).toBe('MAX_DRAWDOWN');
    expect(b.level).toBe('CRITICAL');
  });

  it('a tie reports the static rule, a profit means zero usage', () => {
    expect(usage(100, 200, 360, 720).binding).toBe('MAX_DRAWDOWN');
    const flat = usage(0, 360, 0, 720);
    expect(flat.usedPct.toString()).toBe('0');
    expect(flat.level).toBe('SAFE');
  });

  it('a zero allowance is a full usage, and usage never exceeds 100', () => {
    expect(usage(0, 0, 0, 720).level).toBe('BREACHED');
    expect(usage(5000, 360, 0, 720).usedPct.toString()).toBe('100');
  });

  it('is BREACHED exactly when the risk rules report a hard breach (equality fails the account)', () => {
    const base: RiskInput = {
      stage: 'CHALLENGE',
      startingBalance: d(12000),
      dayStartBalance: d(12000),
      equity: d(12000),
      dailyLossPct: d(3),
      maxDrawdownPct: d(6),
      profitTargetPct: d(10),
    };
    // Daily floor is 11640 on day one, so the sweep crosses it between 11641 and 11639
    for (let eq = 12400; eq >= 11200; eq -= 10) {
      for (const dayStart of [12000, 12500, 11500]) {
        const input = { ...base, equity: d(eq), dayStartBalance: d(dayStart) };
        const r = evaluateRisk(input);
        const u = riskUsage({ dailyLoss: r.dailyLoss, dailyAllowance: r.dailyAllowance, drawdown: r.drawdown, drawdownLimit: r.drawdownLimit });
        expect(u.level === 'BREACHED').toBe(r.breach !== null);
      }
    }
    // The exact floor
    const atFloor = evaluateRisk({ ...base, equity: d(11640) });
    expect(atFloor.breach).toBe('DAILY_LOSS');
    expect(riskUsage({ dailyLoss: atFloor.dailyLoss, dailyAllowance: atFloor.dailyAllowance, drawdown: atFloor.drawdown, drawdownLimit: atFloor.drawdownLimit }).level).toBe('BREACHED');
  });
});