import { describe, expect, it } from 'vitest';
import { customMultiplier, quote } from '../src/modules/payments/checkout-products';

describe('checkout products', () => {
  it('Breeze: $100 buys $7,500 with the 4% / 7% floors', () => {
    const q = quote('BREEZE', 100);
    expect(q.fundingAmount).toBe(7500);
    expect(q.initialDailyFloor).toBe(7200);
    expect(q.staticFloor).toBe(6975);
    expect(q.rules.profitTargetPct).toBe(8);
    expect(q.stage).toBe('CHALLENGE');
  });

  it('Elite at the maximum payment and Instant funded at once', () => {
    expect(quote('ELITE', 1500).fundingAmount).toBe(172_500);
    const i = quote('INSTANT', 580);
    expect(i.fundingAmount).toBe(20_300);
    expect(i.stage).toBe('FUNDED');
    expect(i.rules.profitTargetPct).toBe(0);
  });

  it('accepts any whole dollar from $25 to $1,500 only', () => {
    expect(quote('ELITE', 583).fundingAmount).toBe(67_045);
    for (const bad of [24, 1501, 25.5, Number.NaN]) expect(() => quote('ELITE', bad)).toThrow(/whole dollar/);
  });

  it('Capital Your Way: default choices = 115x, range kept inside 35-215x, invalid choices refused', () => {
    expect(quote('CUSTOM', 100).multiplier).toBe(115);
    expect(customMultiplier({ profitTargetPct: 12, dailyLossPct: 2, maxDrawdownPct: 3, profitSplitPct: 80 })).toBe(215);
    expect(customMultiplier({ profitTargetPct: 8, dailyLossPct: 5, maxDrawdownPct: 8, profitSplitPct: 90 })).toBeGreaterThanOrEqual(35);
    expect(() => quote('CUSTOM', 100, { profitTargetPct: 9 })).toThrow(/profitTargetPct must be one of/);
    expect(() => quote('CUSTOM', 100, { dailyLossPct: 5, maxDrawdownPct: 3 })).toThrow(/daily loss limit cannot be larger/);
  });
});
