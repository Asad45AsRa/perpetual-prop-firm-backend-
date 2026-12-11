import { describe, expect, it } from 'vitest';
import { MAX_ACCOUNT_SIZE, PRODUCTS, assertAccountSize, customMultiplier, maxFeeFor, provisioningFrom, quote } from '../src/modules/payments/checkout-products';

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
    expect(i.snapshot.profitTargetPct).toBe(0);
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

describe('CHK-01 account ceiling', () => {
  const top = { profitTargetPct: 12, dailyLossPct: 2, maxDrawdownPct: 3, profitSplitPct: 80 }; // 215x
  it('exactly $200,000 is accepted, anything above is refused (never shrunk)', () => {
    expect(() => assertAccountSize(MAX_ACCOUNT_SIZE)).not.toThrow();
    expect(() => assertAccountSize(MAX_ACCOUNT_SIZE + 1)).toThrow(/limited to \$200,000/);
    expect(() => assertAccountSize(0)).toThrow(/greater than 0/);
  });
  it('Capital Your Way 215x: $930 fits ($199,950), $931 and $1,500 are refused with the highest fee', () => {
    expect(maxFeeFor(215)).toBe(930);
    expect(quote('CUSTOM', 930, top).fundingAmount).toBe(199_950);
    expect(() => quote('CUSTOM', 931, top)).toThrow(/highest fee for this choice is \$930/);
    expect(() => quote('CUSTOM', 1500, top)).toThrow(/ACCOUNT|limited/);
  });
  it('fixed products below the ceiling keep the full $1,500 range', () => {
    expect(maxFeeFor(115)).toBe(1500);
    expect(quote('ELITE', 1500).limits.maxFee).toBe(1500);
  });
});

describe('CHK-02 product availability', () => {
  it('a disabled product cannot be quoted (so not bought by a direct request)', () => {
    PRODUCTS.CUSTOM.enabled = false;
    try {
      expect(() => quote('CUSTOM', 100)).toThrow(/not available for new purchases/);
    } finally {
      PRODUCTS.CUSTOM.enabled = true;
    }
  });
});

describe('CHK-06 versioned rules', () => {
  it('an accepted quote keeps its rules after the product changes; new quotes use the new version', () => {
    const accepted = quote('INSTANT', 100).snapshot;
    const before = { ...PRODUCTS.INSTANT };
    Object.assign(PRODUCTS.INSTANT, { version: 2, dailyLossPct: 4, profitSplitPct: 90 });
    try {
      const old = provisioningFrom(accepted);
      expect(accepted.version).toBe(1);
      expect(old.rules.dailyLossPct).toBe(3);
      expect(old.profitSplitPct).toBe(80);
      expect(old.stage).toBe('FUNDED');
      const fresh = quote('INSTANT', 100).snapshot;
      expect(fresh.version).toBe(2);
      expect(fresh.dailyLossPct).toBe(4);
      expect(fresh.profitSplitPct).toBe(90);
      // Provisioning the same snapshot twice gives the same account (idempotent input)
      expect(provisioningFrom(accepted)).toEqual(old);
    } finally {
      Object.assign(PRODUCTS.INSTANT, before);
    }
  });
  it('a snapshot over the ceiling is refused at provisioning too', () => {
    const s = { ...quote('BREEZE', 100).snapshot, accountSize: MAX_ACCOUNT_SIZE + 1 };
    expect(() => provisioningFrom(s)).toThrow(/limited to \$200,000/);
  });
});
