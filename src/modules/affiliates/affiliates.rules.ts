import { z } from 'zod';
import { Decimal, toD } from '../../utils/decimal';

// ------------------------------- Levels --------------------------------

export const AFFILIATE_LEVELS = ['AXIS', 'ONYX', 'APEX'] as const;
export type AffiliateLevelName = (typeof AFFILIATE_LEVELS)[number];

/** AXIS = 1, ONYX = 2, APEX = 3 (the "Level 1 / 2 / 3" of the dashboard). */
export const levelNumber = (level: AffiliateLevelName) => AFFILIATE_LEVELS.indexOf(level) + 1;

// Defaults of the "affiliate" platform setting. Admins change them on the settings page (PUT /admin/settings/affiliate).
// Percentages are plain numbers: '15' means 15 percent.
export const AFFILIATE_SETTING_DEFAULTS = {
  // Legacy flat rate of the first version. Not used any more: rates come from the levels below.
  commissionPct: '10',
  // SIGNUPS = every referred sign-up counts towards the level. PAID = only referred users who bought a paid challenge.
  levelBasis: 'SIGNUPS',
  // Days a commission is held before it can be withdrawn (so a refunded sale can still be reversed)
  holdDays: 14,
  // Smallest withdrawal (USD)
  minPayoutUsd: '50',
  // After a payout wallet is saved or changed, withdrawals stay blocked for this many hours
  walletChangeCooldownHours: 24,
  // A commission with a fraud flag (for example same IP as the affiliate) waits for an admin decision
  holdFlaggedCommissions: true,
  levels: [
    { level: 'AXIS', minReferrals: 0, commissionPct: '15', recurringPct: '10' },
    { level: 'ONYX', minReferrals: 51, commissionPct: '17', recurringPct: '10' },
    { level: 'APEX', minReferrals: 251, commissionPct: '20', recurringPct: '10' },
  ],
} as const;

const pct = z
  .union([z.string(), z.number()])
  .transform((v) => String(v).trim())
  .refine((v) => /^\d+(\.\d{1,4})?$/.test(v) && Number(v) <= 100, 'Percent must be a number from 0 to 100');
const usd = z
  .union([z.string(), z.number()])
  .transform((v) => String(v).trim())
  .refine((v) => /^\d+(\.\d{1,2})?$/.test(v) && Number(v) > 0, 'Enter an amount above 0');

const levelSchema = z.object({
  level: z.enum(AFFILIATE_LEVELS),
  minReferrals: z.coerce.number().int().min(0).max(1_000_000),
  commissionPct: pct,
  recurringPct: pct,
  
});

export const affiliateSettingsSchema = z
  .object({
    commissionPct: pct.optional(),
    levelBasis: z.enum(['SIGNUPS', 'PAID']),
    holdDays: z.coerce.number().int().min(0).max(365),
    minPayoutUsd: usd,
    walletChangeCooldownHours: z.coerce.number().int().min(0).max(720),
    holdFlaggedCommissions: z.boolean(),
    levels: z.array(levelSchema).length(3),
  })
  .superRefine((v, ctx) => {
    const order = v.levels.map((l) => l.level);
    if (AFFILIATE_LEVELS.some((l, i) => order[i] !== l)) {
      ctx.addIssue({ code: 'custom', path: ['levels'], message: 'Levels must be listed in this order: AXIS, ONYX, APEX' });
      return;
    }
    if (v.levels[0].minReferrals !== 0) ctx.addIssue({ code: 'custom', path: ['levels', 0, 'minReferrals'], message: 'AXIS must start at 0 referrals' });
    for (let i = 1; i < v.levels.length; i++) {
      if (v.levels[i].minReferrals <= v.levels[i - 1].minReferrals) {
        ctx.addIssue({ code: 'custom', path: ['levels', i, 'minReferrals'], message: 'Each level must need more referrals than the one before' });
      }
    }
  });

export type AffiliateSettingsInput = z.infer<typeof affiliateSettingsSchema>;

export interface LevelConfig {
  level: AffiliateLevelName;
  minReferrals: number;
  commissionPct: Decimal;
  recurringPct: Decimal;
}

export interface AffiliateConfig {
  /** Ascending by minReferrals (AXIS, ONYX, APEX). */
  levels: LevelConfig[];
  levelBasis: 'SIGNUPS' | 'PAID';
  holdDays: number;
  minPayoutUsd: Decimal;
  walletChangeCooldownHours: number;
  holdFlaggedCommissions: boolean;
}

function toConfig(v: AffiliateSettingsInput): AffiliateConfig {
  return {
    levels: v.levels.map((l) => ({ level: l.level, minReferrals: l.minReferrals, commissionPct: toD(l.commissionPct), recurringPct: toD(l.recurringPct) })),
    levelBasis: v.levelBasis,
    holdDays: v.holdDays,
    minPayoutUsd: toD(v.minPayoutUsd),
    walletChangeCooldownHours: v.walletChangeCooldownHours,
    holdFlaggedCommissions: v.holdFlaggedCommissions,
  };
}

/** Admin input: the stored setting with the given fields replaced. Throws a zod error when the result is not valid. */
export function validateAffiliateSettings(current: unknown, patch: unknown): AffiliateSettingsInput {
  const merged = { ...AFFILIATE_SETTING_DEFAULTS, ...((current as object) ?? {}), ...((patch as object) ?? {}) };
  return affiliateSettingsSchema.parse(merged);
}

/** Reads the stored setting. A broken stored value never stops sales: the built-in defaults are used and `error` says why. */
export function parseAffiliateConfig(raw: unknown): { config: AffiliateConfig; error?: string } {
  const parsed = affiliateSettingsSchema.safeParse({ ...AFFILIATE_SETTING_DEFAULTS, ...((raw as object) ?? {}) });
  if (parsed.success) return { config: toConfig(parsed.data) };
  const fallback = affiliateSettingsSchema.parse(AFFILIATE_SETTING_DEFAULTS);
  return { config: toConfig(fallback), error: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ') };
}

/** Level a referral count reaches on its own. */
export function levelForReferrals(count: number, levels: LevelConfig[]): AffiliateLevelName {
  let result = levels[0].level;
  for (const l of levels) if (count >= l.minReferrals) result = l.level;
  return result;
}

export interface TermsProfile {
  levelOverride?: AffiliateLevelName | null;
  commissionPctOverride?: { toString(): string } | null;
  recurringPctOverride?: { toString(): string } | null;
  holdDays?: number | null;
}

export interface AffiliateTerms {
  autoLevel: AffiliateLevelName;
  level: AffiliateLevelName;
  levelOverridden: boolean;
  commissionPct: Decimal;
  recurringPct: Decimal;
  commissionOverridden: boolean;
  recurringOverridden: boolean;
  holdDays: number;
  /** The level after the current one, null at the top. */
  nextLevel: LevelConfig | null;
  /** 0 to 1 towards the next level (1 at the top). */
  progress: number;
}

/** What an affiliate earns right now: admin overrides first, then the level, then the platform setting. */
export function resolveTerms(input: { referrals: number; config: AffiliateConfig; profile: TermsProfile | null }): AffiliateTerms {
  const { referrals, config, profile } = input;
  const autoLevel = levelForReferrals(referrals, config.levels);
  const level = profile?.levelOverride ?? autoLevel;
  const idx = Math.max(0, AFFILIATE_LEVELS.indexOf(level));
  const levelCfg = config.levels[idx];
  const nextLevel = config.levels[idx + 1] ?? null;
  const commissionOverridden = profile?.commissionPctOverride != null;
  const recurringOverridden = profile?.recurringPctOverride != null;
  return {
    autoLevel,
    level,
    levelOverridden: profile?.levelOverride != null && profile.levelOverride !== autoLevel,
    commissionPct: commissionOverridden ? toD(profile!.commissionPctOverride!) : levelCfg.commissionPct,
    recurringPct: recurringOverridden ? toD(profile!.recurringPctOverride!) : levelCfg.recurringPct,
    commissionOverridden,
    recurringOverridden,
    holdDays: profile?.holdDays ?? config.holdDays,
    nextLevel,
    progress: nextLevel ? Math.min(1, Math.max(0, referrals / nextLevel.minReferrals)) : 1,
  };
}

/** Commission in USD, rounded to cents (half up). */
export const commissionAmount = (base: { toString(): string }, ratePct: { toString(): string }): Decimal =>
  toD(base).mul(toD(ratePct)).div(100).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);

/** "0–50", "51–250", "251+" */
export function levelRange(index: number, levels: LevelConfig[]): string {
  const from = levels[index].minReferrals;
  const next = levels[index + 1];
  return next ? `${from}–${next.minReferrals - 1}` : `${from}+`;
}

// ------------------------------ Referral code ----------------------------

const RESERVED_CODES = new Set(['ADMIN', 'PERPEYE', 'SUPPORT', 'TEST', 'NULL', 'UNDEFINED', 'REF', 'API', 'STAFF', 'TEAM']);

/** Codes are stored upper case (sign-up looks them up upper case). */
export const normalizeReferralCode = (code: string) => code.trim().toUpperCase();

/** 3 to 20 letters, numbers, "-" or "_" (same rule as the dashboard form). */
export const isValidReferralCode = (code: string) => /^[A-Z0-9_-]{3,20}$/.test(normalizeReferralCode(code));
export const isReservedReferralCode = (code: string) => RESERVED_CODES.has(normalizeReferralCode(code));

/** USDC on BNB Smart Chain: 0x followed by 40 hex characters. */
export const isValidBscAddress = (address: string) => /^0x[a-fA-F0-9]{40}$/.test(address);
/** BNB Smart Chain transaction hash. */
export const isValidBscTxHash = (hash: string) => /^0x[a-fA-F0-9]{64}$/.test(hash);

// -------------------------------- Helpers --------------------------------

/** Referred user as shown to the affiliate (never the e-mail address). */
export const displayRef = (u: { id: string; username: string | null }) => u.username ?? `user_${u.id.slice(0, 6)}`;

/** USD with two decimals as a string ("930.00"). */
export const money = (v: { toString(): string } | null | undefined): string => toD(v ?? 0).toFixed(2);

/** Percentage as a plain number (15, 17.5). */
export const pctNumber = (v: { toString(): string }): number => Number(toD(v).toString());

/** Clicks to sign-ups in percent with one decimal, never above 100. */
export function conversionRate(clicks: number, signups: number): number {
  if (clicks <= 0) return 0;
  return Math.min(100, Math.round((signups / clicks) * 1000) / 10);
}

/** Change against the previous period in percent (one decimal). null when there is nothing to compare with. */
export function percentChange(current: { toString(): string }, previous: { toString(): string }): number | null {
  const prev = toD(previous);
  if (prev.lte(0)) return null;
  return toD(current).minus(prev).div(prev).mul(100).toDecimalPlaces(1).toNumber();
}

export const dayKey = (d: Date) => d.toISOString().slice(0, 10);
export const startOfUtcDay = (d: Date) => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
export const startOfUtcMonth = (d: Date) => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1));
export const addDays = (d: Date, days: number) => new Date(d.getTime() + days * 86_400_000);

/** Every UTC day from `from` to `to` inclusive as YYYY-MM-DD. */
export function daysBetween(from: Date, to: Date): string[] {
  const out: string[] = [];
  for (let d = startOfUtcDay(from); d.getTime() <= to.getTime(); d = addDays(d, 1)) out.push(dayKey(d));
  return out;
}

export const RANGES = ['all', '7d', '30d', '90d'] as const;
export type RangeKey = (typeof RANGES)[number];
export const rangeDays = (range: RangeKey): number | null => (range === 'all' ? null : Number(range.replace('d', '')));

/** Dashboard status chip of a withdrawal: PENDING and APPROVED both read "Pending". */
export function payoutDisplayStatus(status: 'PENDING' | 'APPROVED' | 'REJECTED' | 'PAID'): 'Pending' | 'Paid' | 'Rejected' {
  return status === 'PAID' ? 'Paid' : status === 'REJECTED' ? 'Rejected' : 'Pending';
}

/** When withdrawals are allowed again after a wallet change (null = not blocked). */
export function walletCooldownEnd(walletUpdatedAt: Date | null | undefined, hours: number, now = new Date()): Date | null {
  if (!walletUpdatedAt || hours <= 0) return null;
  const end = new Date(walletUpdatedAt.getTime() + hours * 3_600_000);
  return end.getTime() > now.getTime() ? end : null;
}