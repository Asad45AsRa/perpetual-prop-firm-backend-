import { describe, expect, it } from 'vitest';
import {
  AFFILIATE_SETTING_DEFAULTS,
  commissionAmount,
  conversionRate,
  isValidBscAddress,
  isValidBscTxHash,
  isValidReferralCode,
  levelForReferrals,
  levelRange,
  parseAffiliateConfig,
  percentChange,
  resolveTerms,
  validateAffiliateSettings,
  walletCooldownEnd,
} from '../src/modules/affiliates/affiliates.rules';

const { config } = parseAffiliateConfig({});

describe('levels', () => {
  it('uses the thresholds 0-50 / 51-250 / 251+', () => {
    expect(levelForReferrals(0, config.levels)).toBe('AXIS');
    expect(levelForReferrals(50, config.levels)).toBe('AXIS');
    expect(levelForReferrals(51, config.levels)).toBe('ONYX');
    expect(levelForReferrals(250, config.levels)).toBe('ONYX');
    expect(levelForReferrals(251, config.levels)).toBe('APEX');
  });
  it('labels the ranges', () => {
    expect(config.levels.map((_, i) => levelRange(i, config.levels))).toEqual(['0–50', '51–250', '251+']);
  });
});

describe('resolveTerms', () => {
  it('follows the level when the admin set nothing', () => {
    const t = resolveTerms({ referrals: 128, config, profile: null });
    expect(t.level).toBe('ONYX');
    expect(t.commissionPct.toString()).toBe('17');
    expect(t.recurringPct.toString()).toBe('10');
    expect(t.holdDays).toBe(14);
    expect(t.nextLevel?.level).toBe('APEX');
  });
  it('an admin percentage wins over the level', () => {
    const t = resolveTerms({ referrals: 3, config, profile: { commissionPctOverride: '33.5', recurringPctOverride: '12' } });
    expect(t.level).toBe('AXIS');
    expect(t.commissionPct.toString()).toBe('33.5');
    expect(t.recurringPct.toString()).toBe('12');
    expect(t.commissionOverridden && t.recurringOverridden).toBe(true);
  });
  it('an admin level gives that level rates even with few referrals', () => {
    const t = resolveTerms({ referrals: 3, config, profile: { levelOverride: 'APEX' } });
    expect(t.level).toBe('APEX');
    expect(t.autoLevel).toBe('AXIS');
    expect(t.levelOverridden).toBe(true);
    expect(t.commissionPct.toString()).toBe('20');
    expect(t.nextLevel).toBeNull();
    expect(t.progress).toBe(1);
  });
  it('hold days of the affiliate beat the platform setting', () => {
    expect(resolveTerms({ referrals: 0, config, profile: { holdDays: 3 } }).holdDays).toBe(3);
  });
});

describe('money', () => {
  it('rounds the commission to cents, half up', () => {
    expect(commissionAmount('99.5', '15').toFixed(2)).toBe('14.93');
    expect(commissionAmount('100', '17.5').toFixed(2)).toBe('17.50');
    expect(commissionAmount('100', '0').toFixed(2)).toBe('0.00');
  });
  it('conversion and period change', () => {
    expect(conversionRate(0, 5)).toBe(0);
    expect(conversionRate(200, 15)).toBe(7.5);
    expect(conversionRate(10, 30)).toBe(100);
    expect(percentChange('114.6', '100')).toBe(14.6);
    expect(percentChange('10', '0')).toBeNull();
  });
});

describe('validation', () => {
  it('referral code and wallet formats', () => {
    expect(isValidReferralCode('hafiz')).toBe(true);
    expect(isValidReferralCode('ab')).toBe(false);
    expect(isValidReferralCode('has space')).toBe(false);
    expect(isValidBscAddress(`0x${'a'.repeat(40)}`)).toBe(true);
    expect(isValidBscAddress(`0x${'a'.repeat(39)}`)).toBe(false);
    expect(isValidBscTxHash(`0x${'b'.repeat(64)}`)).toBe(true);
  });
  it('wallet cooldown', () => {
    const now = new Date('2026-12-10T12:00:00Z');
    expect(walletCooldownEnd(new Date('2026-12-10T00:00:00Z'), 24, now)?.toISOString()).toBe('2026-12-11T00:00:00.000Z');
    expect(walletCooldownEnd(new Date('2026-12-08T00:00:00Z'), 24, now)).toBeNull();
    expect(walletCooldownEnd(null, 24, now)).toBeNull();
  });
});

describe('admin settings', () => {
  it('accepts a partial change on top of the stored settings', () => {
    const v = validateAffiliateSettings({}, { holdDays: 7 });
    expect(v.holdDays).toBe(7);
    expect(v.levels).toHaveLength(3);
  });
  it('rejects levels that are out of order or above 100 percent', () => {
    const levels = AFFILIATE_SETTING_DEFAULTS.levels.map((l) => ({ ...l }));
    expect(() => validateAffiliateSettings({}, { levels: [levels[0], { ...levels[1], minReferrals: 0 }, levels[2]] })).toThrow();
    expect(() => validateAffiliateSettings({}, { levels: [{ ...levels[0], commissionPct: '120' }, levels[1], levels[2]] })).toThrow();
    expect(() => validateAffiliateSettings({}, { levels: [levels[1], levels[0], levels[2]] })).toThrow();
  });
  it('a broken stored value falls back to the defaults', () => {
    const r = parseAffiliateConfig({ holdDays: -4 });
    expect(r.error).toBeTruthy();
    expect(r.config.holdDays).toBe(14);
  });
});