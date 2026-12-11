import { ApiError } from '../../utils/api-error';

// =====================================================================
// "Pay what you choose" checkout products (pure, no database).
//
// The trader pays a whole-dollar fee between PAYMENT_MIN and the product's maximum fee; the account they trade with is
// size = fee x multiplier (fee = size / multiplier). Rules per product (version 1):
//   Elite             115x  challenge  target 10%  daily 3%  max 6%  split 80%
//   Breeze             75x  challenge  target  8%  daily 4%  max 7%  split 80%
//   Instant            35x  funded at once (no target)  daily 3%  max 6%  split 80%  (exposure cap 3x)
//   Capital Your Way  35-215x  challenge  target 8/10/12%  daily 2-5%  max 3-8%  split 80/85/90%
// Minimum trading days: 0 everywhere. Payouts: one every 24 hours, $20 minimum.
//
// Limits (QA CHK-01 / CHK-05): no account may be larger than MAX_ACCOUNT_SIZE; Instant purchases are limited by the
// trader's total active funded capital (checked at checkout AND again, under a per-user lock, at activation).
// Owner decisions still open (QA CHK-02..04): product availability (`enabled`), final multipliers / maximum fees, and the
// fee step (FEE_STEP; 1 = any whole dollar). They are single settings here, nothing else needs to change.
// =====================================================================

export const PAYMENT_MIN = 25;
export const PAYMENT_MAX = 1500;
// Fee increment in dollars (owner decision CHK-04: 1 = any whole dollar, 5 = $25, $30, $35 ...)
export const FEE_STEP = 1;
// No account may start above this size, whatever the fee and multiplier (CHK-01)
export const MAX_ACCOUNT_SIZE = 200_000;
// Instant accounts: at most this much active funded capital per trader (existing funded accounts included)
export const INSTANT_FUNDED_CAP = 500_000;

export type ProductKey = 'ELITE' | 'BREEZE' | 'INSTANT' | 'CUSTOM';
export const PRODUCT_KEYS: ProductKey[] = ['ELITE', 'BREEZE', 'INSTANT', 'CUSTOM'];

export interface ProductRules {
  profitTargetPct: number;
  dailyLossPct: number;
  maxDrawdownPct: number;
  profitSplitPct: number;
}

export interface Product extends ProductRules {
  key: ProductKey;
  // Immutable rule version: ANY change of a product's rules or multiplier must add 1 (CHK-06). Purchases keep the version
  // they were quoted with; new quotes use the current one.
  version: number;
  name: string;
  // false: no new quotes or purchases (owner decision CHK-02); existing accounts are never touched
  enabled: boolean;
  // Fixed multiplier; for CUSTOM the multiplier of the default choices (the real one comes from customMultiplier)
  multiplier: number;
  // false: the account is funded at activation (no evaluation, no profit target)
  challenge: boolean;
  grossExposureMultiple: number;
  maxLeverage: number;
}

export const PRODUCTS: Record<ProductKey, Product> = {
  ELITE: { key: 'ELITE', version: 1, name: 'Elite', enabled: true, multiplier: 115, challenge: true, profitTargetPct: 10, dailyLossPct: 3, maxDrawdownPct: 6, profitSplitPct: 80, grossExposureMultiple: 10, maxLeverage: 20 },
  BREEZE: { key: 'BREEZE', version: 1, name: 'Breeze', enabled: true, multiplier: 75, challenge: true, profitTargetPct: 8, dailyLossPct: 4, maxDrawdownPct: 7, profitSplitPct: 80, grossExposureMultiple: 10, maxLeverage: 20 },
  INSTANT: { key: 'INSTANT', version: 1, name: 'Instant', enabled: true, multiplier: 35, challenge: false, profitTargetPct: 0, dailyLossPct: 3, maxDrawdownPct: 6, profitSplitPct: 80, grossExposureMultiple: 3, maxLeverage: 20 },
  // shortcut: stays enabled with provisional pricing until the owner decides (CHK-02 / CHK-03)
  CUSTOM: { key: 'CUSTOM', version: 1, name: 'Capital Your Way', enabled: true, multiplier: 115, challenge: true, profitTargetPct: 10, dailyLossPct: 3, maxDrawdownPct: 6, profitSplitPct: 80, grossExposureMultiple: 10, maxLeverage: 20 },
};

export const CUSTOM_OPTIONS = {
  profitTargetPct: [8, 10, 12],
  dailyLossPct: [2, 3, 4, 5],
  maxDrawdownPct: [3, 4, 5, 6, 7, 8],
  profitSplitPct: [80, 85, 90],
} as const;
export const CUSTOM_MULTIPLIER_RANGE = { min: 35, max: 215 } as const;

// shortcut: PROVISIONAL Capital Your Way pricing until the client confirms the real table. Each choice scales the
// default (10 / 3 / 6 / 80 = 115x, the Elite rules): harder objectives and tighter limits give more capital, a higher
// split gives less; the result is rounded to 5x and kept inside 35-215x. Replace these factors with the approved table.
const FACTORS = {
  profitTargetPct: { 8: 0.8, 10: 1, 12: 1.25 },
  dailyLossPct: { 2: 1.25, 3: 1, 4: 0.85, 5: 0.7 },
  maxDrawdownPct: { 3: 1.3, 4: 1.2, 5: 1.1, 6: 1, 7: 0.9, 8: 0.8 },
  profitSplitPct: { 80: 1, 85: 0.9, 90: 0.8 },
} as Record<keyof ProductRules, Record<number, number>>;

export function customMultiplier(c: ProductRules) {
  const f = (Object.keys(FACTORS) as (keyof ProductRules)[]).reduce((m, k) => m * FACTORS[k][c[k]], 1);
  const raw = Math.round((PRODUCTS.CUSTOM.multiplier * f) / 5) * 5;
  return Math.min(CUSTOM_MULTIPLIER_RANGE.max, Math.max(CUSTOM_MULTIPLIER_RANGE.min, raw));
}

/** Largest fee that keeps the account at or under MAX_ACCOUNT_SIZE for this multiplier, on the fee step. */
export function maxFeeFor(multiplier: number) {
  const bySize = Math.floor(MAX_ACCOUNT_SIZE / multiplier / FEE_STEP) * FEE_STEP;
  return Math.min(PAYMENT_MAX, bySize);
}

/** Checks the Capital Your Way choices; refuses values outside the offered options. */
export function validateCustom(c: Partial<ProductRules> | undefined): ProductRules {
  const rules = { ...PRODUCTS.CUSTOM, ...(c ?? {}) };
  const out = {} as ProductRules;
  for (const k of Object.keys(CUSTOM_OPTIONS) as (keyof ProductRules)[]) {
    const v = Number(rules[k]);
    if (!(CUSTOM_OPTIONS[k] as readonly number[]).includes(v)) {
      throw ApiError.unprocessable('INVALID_CUSTOM_RULES', `${k} must be one of ${CUSTOM_OPTIONS[k].join(', ')}`, { field: k, options: CUSTOM_OPTIONS[k] });
    }
    out[k] = v;
  }
  // A daily limit wider than the total limit could never be reached
  if (out.dailyLossPct > out.maxDrawdownPct) {
    throw ApiError.unprocessable('INVALID_CUSTOM_RULES', 'The daily loss limit cannot be larger than the max loss', { field: 'dailyLossPct' });
  }
  return out;
}

export function validateAmount(amount: number) {
  if (!Number.isInteger(amount) || amount < PAYMENT_MIN || amount > PAYMENT_MAX || (amount - PAYMENT_MIN) % FEE_STEP !== 0) {
    throw ApiError.unprocessable(
      'INVALID_AMOUNT',
      FEE_STEP === 1
        ? `Payment must be a whole dollar amount from $${PAYMENT_MIN} to $${PAYMENT_MAX}`
        : `Payment must be from $${PAYMENT_MIN} to $${PAYMENT_MAX} in steps of $${FEE_STEP}`,
      { min: PAYMENT_MIN, max: PAYMENT_MAX, step: FEE_STEP },
    );
  }
}

/** Refuses an account above the per-account ceiling (never shrinks it silently). Shared by every provisioning path. */
export function assertAccountSize(size: number, multiplier?: number) {
  if (!(size > 0)) throw ApiError.unprocessable('INVALID_ACCOUNT_SIZE', 'The account size must be greater than 0');
  if (size > MAX_ACCOUNT_SIZE) {
    throw ApiError.unprocessable('ACCOUNT_SIZE_LIMIT', `Accounts are limited to $${MAX_ACCOUNT_SIZE.toLocaleString('en-US')}${multiplier ? `: the highest fee for this choice is $${maxFeeFor(multiplier)}` : ''}`, {
      maxAccountSize: MAX_ACCOUNT_SIZE,
      requested: size,
      ...(multiplier ? { maxFee: maxFeeFor(multiplier) } : {}),
    });
  }
}

/**
 * Everything an accepted quote promises, frozen on the purchase (CHK-06). Activation builds the account from THIS only,
 * so a later product change never alters a pending purchase or an existing account.
 */
export interface ProductSnapshot {
  product: ProductKey;
  version: number;
  name: string;
  fee: number;
  multiplier: number;
  accountSize: number;
  stage: 'CHALLENGE' | 'FUNDED';
  profitTargetPct: number;
  dailyLossPct: number;
  maxDrawdownPct: number;
  profitSplitPct: number;
  grossExposureMultiple: number;
  maxLeverage: number;
  quotedAt: string;
}

export interface Quote {
  product: ProductKey;
  version: number;
  name: string;
  amount: number;
  multiplier: number;
  // Starting trading capital of the account (amount x multiplier)
  fundingAmount: number;
  challenge: boolean;
  stage: 'CHALLENGE' | 'FUNDED';
  rules: ProductRules & { minTradingDays: 0; payoutFrequency: string };
  limits: { minFee: number; maxFee: number; feeStep: number; maxAccountSize: number };
  // Equity floors at the start: daily = capital x (1 - daily %), static = capital x (1 - max %)
  initialDailyFloor: number;
  staticFloor: number;
  snapshot: ProductSnapshot;
}

/** Price quote of one choice: validates it and returns the capital, rules, floors and the snapshot a purchase keeps. */
export function quote(product: ProductKey, amount: number, custom?: Partial<ProductRules>, now: Date = new Date()): Quote {
  const p = PRODUCTS[product];
  if (!p) throw ApiError.unprocessable('INVALID_PRODUCT', 'Unknown product');
  if (!p.enabled) throw ApiError.unprocessable('PRODUCT_UNAVAILABLE', `${p.name} is not available for new purchases`);
  validateAmount(amount);
  const rules: ProductRules = product === 'CUSTOM' ? validateCustom(custom) : { profitTargetPct: p.profitTargetPct, dailyLossPct: p.dailyLossPct, maxDrawdownPct: p.maxDrawdownPct, profitSplitPct: p.profitSplitPct };
  const multiplier = product === 'CUSTOM' ? customMultiplier(rules) : p.multiplier;
  const fundingAmount = amount * multiplier;
  assertAccountSize(fundingAmount, multiplier);
  const stage = p.challenge ? 'CHALLENGE' : 'FUNDED';
  return {
    product,
    version: p.version,
    name: p.name,
    amount,
    multiplier,
    fundingAmount,
    challenge: p.challenge,
    stage,
    rules: { ...rules, minTradingDays: 0, payoutFrequency: 'One payout every 24 hours, $20 minimum' },
    limits: { minFee: PAYMENT_MIN, maxFee: maxFeeFor(multiplier), feeStep: FEE_STEP, maxAccountSize: MAX_ACCOUNT_SIZE },
    initialDailyFloor: Math.round(fundingAmount * (100 - rules.dailyLossPct)) / 100,
    staticFloor: Math.round(fundingAmount * (100 - rules.maxDrawdownPct)) / 100,
    snapshot: {
      product,
      version: p.version,
      name: p.name,
      fee: amount,
      multiplier,
      accountSize: fundingAmount,
      stage,
      // A funded-at-once account has no evaluation target
      profitTargetPct: p.challenge ? rules.profitTargetPct : 0,
      dailyLossPct: rules.dailyLossPct,
      maxDrawdownPct: rules.maxDrawdownPct,
      profitSplitPct: rules.profitSplitPct,
      grossExposureMultiple: p.grossExposureMultiple,
      maxLeverage: p.maxLeverage,
      quotedAt: now.toISOString(),
    },
  };
}

/** What activation creates from a purchase's frozen snapshot (pure, so the version guarantee is testable). */
export function provisioningFrom(s: ProductSnapshot) {
  assertAccountSize(s.accountSize);
  return {
    size: s.accountSize,
    stage: s.stage,
    profitSplitPct: s.profitSplitPct,
    rules: {
      profitTargetPct: s.stage === 'FUNDED' ? 0 : s.profitTargetPct,
      dailyLossPct: s.dailyLossPct,
      maxDrawdownPct: s.maxDrawdownPct,
      maxLeverage: s.maxLeverage,
      grossExposureMultiple: s.grossExposureMultiple,
    },
  };
}
