// Stable machine-readable error contract (Trading V5.2 section 17, TE-32).
//
// The API keeps the `code` values that existing clients already handle. Where the master specification names the same condition
// differently, the spec name is added as `details.stableCode`, so a client can switch to the official name without a breaking
// change. New situations that exist only in V5.1 / V5.2 use the spec name directly as `code`.
// =====================================================================

export const STABLE_CODE_OF: Record<string, string> = {
  ACCOUNT_NOT_ACTIVE: 'ACCOUNT_NOT_ACTIVE',
  MARKET_DISABLED: 'MARKET_NOT_ENABLED',
  MARKET_FEED_STALE: 'MARKET_DATA_STALE',
  LIQUIDITY_GUARD: 'ENTRY_LIQUIDITY_10PCT',
  LIQUIDITY_UNAVAILABLE: 'ENTRY_LIQUIDITY_10PCT',
  GROSS_EXPOSURE_CAP: 'GROSS_EXPOSURE_LIMIT',
  LEVERAGE_CAP: 'LEVERAGE_TOO_HIGH',
  POST_ONLY_WOULD_TAKE: 'POST_ONLY_WOULD_CROSS',
  REDUCE_ONLY: 'REDUCE_ONLY_VIOLATION',
  REDUCE_ONLY_EXCESS: 'REDUCE_ONLY_VIOLATION',
  TRIGGER_WOULD_FIRE: 'INVALID_TP_SL',
  EXIT_SIZE_EXCEEDS_POSITION: 'REDUCE_ONLY_VIOLATION',
  INSUFFICIENT_MARGIN: 'INSUFFICIENT_MARGIN',
};

// The complete list of stable codes of the master specification (documented in OpenAPI).
export const STABLE_CODES = [
  'ACCOUNT_NOT_ACTIVE',
  'ACCOUNT_BREACHED',
  'MARKET_NOT_ENABLED',
  'MARKET_DATA_STALE',
  'INVALID_MARKET_SNAPSHOT',
  'PRICE_PROTECTION_EXCEEDED',
  'ENTRY_LIQUIDITY_10PCT',
  'INSUFFICIENT_MARGIN',
  'GROSS_EXPOSURE_LIMIT',
  'LEVERAGE_TOO_HIGH',
  'LIMIT_FULL_DEPTH_UNAVAILABLE',
  'POST_ONLY_WOULD_CROSS',
  'REDUCE_ONLY_VIOLATION',
  'INVALID_TP_SL',
  'PROTECTIVE_EXIT_PENDING',
  'BACKSTOP_REFERENCE_PENDING',
  'FUNDING_AWAITING_REFERENCE',
  'RISK_UNVERIFIED',
  'ORDER_CAPACITY_EXCEEDED',
  'CAPACITY_CHANGED',
] as const;

export const stableCodeOf = (code: string): string | undefined => STABLE_CODE_OF[code] ?? ((STABLE_CODES as readonly string[]).includes(code) ? code : undefined);
