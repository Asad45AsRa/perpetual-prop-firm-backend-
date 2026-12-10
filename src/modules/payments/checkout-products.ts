import { ApiError } from '../../utils/api-error';

// =====================================================================
// "Pay what you choose" checkout products (pure, no database).
//
// The trader pays a whole-dollar amount between PAYMENT_MIN and PAYMENT_MAX; the account they trade with is
// amount x the product's funding multiplier. Rules per product:
//   Elite             115x  challenge  target 10%  daily 3%  max 6%  split 80%
//   Breeze             75x  challenge  target  8%  daily 4%  max 7%  split 80%
//   Instant            35x  funded at once (no target)  daily 3%  max 6%  split 80%  (exposure cap 3x)
//   Capital Your Way  35-215x  challenge  target 8/10/12%  daily 2-5%  max 3-8%  split 80/85/90%
// Minimum trading days: 0 everywhere. Payouts: one every 24 hours, $20 minimum.
// =====================================================================

export const PAYMENT_MIN = 25;
export const PAYMENT_MAX = 1500;
// Instant accounts: at most this much active funded capital per trader (existing funded accounts included)
export const INSTANT_FUNDED_CAP = 500_000;

export type ProductKey = 'ELITE' | 'BREEZE' | 'INSTANT' | 'CUSTOM';

export interface ProductRules {
  profitTargetPct: number;
  dailyLossPct: number;
  maxDrawdownPct: number;
  profitSplitPct: number;
}

export interface Product extends ProductRules {
  key: ProductKey;
  name: string;
  // Fixed multiplier; for CUSTOM the multiplier of the default choices (the real one comes from customMultiplier)
  multiplier: number;
  // false: the account is funded at activation (no evaluation, no profit target)
  challenge: boolean;
  grossExposureMultiple: number;
  maxLeverage: number;
}

export const PRODUCTS: Record<ProductKey, Product> = {
  ELITE: { key: 'ELITE', name: 'Elite', multiplier: 115, challenge: true, profitTargetPct: 10, dailyLossPct: 3, maxDrawdownPct: 6, profitSplitPct: 80, grossExposureMultiple: 10, maxLeverage: 20 },
  BREEZE: { key: 'BREEZE', name: 'Breeze', multiplier: 75, challenge: true, profitTargetPct: 8, dailyLossPct: 4, maxDrawdownPct: 7, profitSplitPct: 80, grossExposureMultiple: 10, maxLeverage: 20 },
  INSTANT: { key: 'INSTANT', name: 'Instant', multiplier: 35, challenge: false, profitTargetPct: 0, dailyLossPct: 3, maxDrawdownPct: 6, profitSplitPct: 80, grossExposureMultiple: 3, maxLeverage: 20 },
  CUSTOM: { key: 'CUSTOM', name: 'Capital Your Way', multiplier: 115, challenge: true, profitTargetPct: 10, dailyLossPct: 3, maxDrawdownPct: 6, profitSplitPct: 80, grossExposureMultiple: 10, maxLeverage: 20 },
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
  if (!Number.isInteger(amount) || amount < PAYMENT_MIN || amount > PAYMENT_MAX) {
    throw ApiError.unprocessable('INVALID_AMOUNT', `Payment must be a whole dollar amount from $${PAYMENT_MIN} to $${PAYMENT_MAX}`, { min: PAYMENT_MIN, max: PAYMENT_MAX });
  }
}

export interface Quote {
  product: ProductKey;
  name: string;
  amount: number;
  multiplier: number;
  // Starting trading capital of the account (amount x multiplier)
  fundingAmount: number;
  challenge: boolean;
  stage: 'CHALLENGE' | 'FUNDED';
  rules: ProductRules & { minTradingDays: 0; payoutFrequency: string };
  // Equity floors at the start: daily = capital x (1 - daily %), static = capital x (1 - max %)
  initialDailyFloor: number;
  staticFloor: number;
}

/** Price quote of one choice: validates it and returns the capital, rules and floors it buys. */
export function quote(product: ProductKey, amount: number, custom?: Partial<ProductRules>): Quote {
  const p = PRODUCTS[product];
  if (!p) throw ApiError.unprocessable('INVALID_PRODUCT', 'Unknown product');
  validateAmount(amount);
  const rules: ProductRules = product === 'CUSTOM' ? validateCustom(custom) : { profitTargetPct: p.profitTargetPct, dailyLossPct: p.dailyLossPct, maxDrawdownPct: p.maxDrawdownPct, profitSplitPct: p.profitSplitPct };
  const multiplier = product === 'CUSTOM' ? customMultiplier(rules) : p.multiplier;
  const fundingAmount = amount * multiplier;
  return {
    product,
    name: p.name,
    amount,
    multiplier,
    fundingAmount,
    challenge: p.challenge,
    stage: p.challenge ? 'CHALLENGE' : 'FUNDED',
    rules: { ...rules, minTradingDays: 0, payoutFrequency: 'One payout every 24 hours, $20 minimum' },
    initialDailyFloor: Math.round(fundingAmount * (100 - rules.dailyLossPct)) / 100,
    staticFloor: Math.round(fundingAmount * (100 - rules.maxDrawdownPct)) / 100,
  };
}
