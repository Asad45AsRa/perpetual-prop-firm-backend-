import { describe, expect, it } from 'vitest';
import { Decimal } from '../src/utils/decimal';
import { STABLE_CODES, STABLE_CODE_OF, stableCodeOf } from '../src/modules/trading/engine/error-codes';
import { rulesOf, type RuleSnapshotJson } from '../src/modules/risk/account-rules';

const plan = {
  id: 'plan-1',
  name: 'Elite',
  ruleVersion: 7,
  accountSize: new Decimal(12000),
  profitTargetPct: new Decimal(10),
  dailyLossPct: new Decimal(3),
  maxDrawdownPct: new Decimal(6),
  maxLeverage: 10,
  grossExposureMultiple: 10,
} as never;

describe('immutable account rules (Risk V5.1 RE-03)', () => {
  it('reads the saved snapshot, not the live plan', () => {
    const snap: RuleSnapshotJson = {
      ruleVersion: 3,
      planId: 'plan-1',
      planName: 'Elite',
      startingBalance: '12000',
      stage: 'CHALLENGE',
      profitTargetPct: '10',
      dailyLossPct: '3',
      maxDrawdownPct: '6',
      maxLeverage: 10,
      grossExposureMultiple: 10,
      profitSplitPct: '80',
    };
    // The live plan was edited afterwards (daily loss 5, drawdown 9, version 7)
    const edited = { ...(plan as object), dailyLossPct: new Decimal(5), maxDrawdownPct: new Decimal(9) } as never;
    const rules = rulesOf({ ruleSnapshot: snap as never, startingBalance: new Decimal(12000), stage: 'CHALLENGE', plan: edited });
    expect(rules.dailyLossPct.toFixed()).toBe('3');
    expect(rules.maxDrawdownPct.toFixed()).toBe('6');
    expect(rules.ruleVersion).toBe(3);
    expect(rules.profitSplitPct.toFixed()).toBe('80');
  });

  it('accounts without a snapshot fall back to their linked plan', () => {
    const rules = rulesOf({ ruleSnapshot: null, startingBalance: new Decimal(12000), stage: 'CHALLENGE', plan });
    expect(rules.dailyLossPct.toFixed()).toBe('3');
    expect(rules.ruleVersion).toBe(7);
    expect(rules.profitTargetPct.toFixed()).toBe('10');
  });

  it('a funded account has no evaluation target', () => {
    const rules = rulesOf({ ruleSnapshot: null, startingBalance: new Decimal(12000), stage: 'FUNDED', plan });
    expect(rules.profitTargetPct.toFixed()).toBe('0');
    expect(rules.startingBalance.toFixed()).toBe('12000');
  });
});

describe('stable error contract (Trading V5.2 TE-32)', () => {
  it('maps the legacy codes to the official names', () => {
    expect(stableCodeOf('MARKET_FEED_STALE')).toBe('MARKET_DATA_STALE');
    expect(stableCodeOf('LIQUIDITY_GUARD')).toBe('ENTRY_LIQUIDITY_10PCT');
    expect(stableCodeOf('GROSS_EXPOSURE_CAP')).toBe('GROSS_EXPOSURE_LIMIT');
    expect(stableCodeOf('POST_ONLY_WOULD_TAKE')).toBe('POST_ONLY_WOULD_CROSS');
    expect(stableCodeOf('LEVERAGE_CAP')).toBe('LEVERAGE_TOO_HIGH');
  });
  it('official names map to themselves, unknown codes have no stable name', () => {
    expect(stableCodeOf('PRICE_PROTECTION_EXCEEDED')).toBe('PRICE_PROTECTION_EXCEEDED');
    expect(stableCodeOf('SOMETHING_ELSE')).toBeUndefined();
    for (const c of STABLE_CODES) expect(stableCodeOf(c)).toBe(c);
    for (const target of Object.values(STABLE_CODE_OF)) expect((STABLE_CODES as readonly string[]).includes(target)).toBe(true);
  });
});
