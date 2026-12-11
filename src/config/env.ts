import dotenv from 'dotenv';
import { z } from 'zod';

// Load ".env.<APP_ENV>" first (staging / production), then the plain ".env".
// dotenv never overrides values that are already set, so the first file wins.
const appEnv = process.env.APP_ENV ?? process.env.NODE_ENV ?? 'development';
dotenv.config({ path: `.env.${appEnv}` });
dotenv.config();

const boolFromString = z
  .enum(['true', 'false'])
  .default('true')
  .transform((v) => v === 'true');

const schema = z.object({
  APP_ENV: z.enum(['development', 'staging', 'production', 'test']).default('development'),
  PORT: z.coerce.number().int().default(4000),
  HOST: z.string().default('0.0.0.0'),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace']).default('info'),

  DATABASE_URL: z.string().min(1),

  JWT_ACCESS_SECRET: z.string().min(32),
  JWT_REFRESH_SECRET: z.string().min(32),
  ACCESS_TOKEN_TTL: z.string().default('15m'),
  REFRESH_TOKEN_TTL_DAYS: z.coerce.number().int().default(30),
  MFA_ENCRYPTION_KEY: z.string().regex(/^[0-9a-fA-F]{64}$/, 'must be 64 hex characters'),
  MFA_ISSUER: z.string().default('PerpetualPropFirm'),

  // Session cookies. Frontend and API on different sites (e.g. vercel.app + onrender.com) need
  // COOKIE_SAMESITE=none and COOKIE_SECURE=true. Same site (or localhost) works with lax.
  COOKIE_SAMESITE: z.enum(['lax', 'strict', 'none']).default('lax'),
  COOKIE_SECURE: z.enum(['true', 'false']).optional(),
  COOKIE_DOMAIN: z.string().optional(),

  // Google sign-in (Google Identity Services client id). Empty = Google sign-in disabled.
  GOOGLE_CLIENT_ID: z.string().optional().default(''),

  // TESTING ONLY: every customer sign-in code is this value (e.g. 654321) instead of a random one.
  // Anyone could sign in as anyone with it, so it is ignored in production (see fixedLoginCode below).
  FIXED_LOGIN_CODE: z.string().regex(/^\d{6}$/, 'FIXED_LOGIN_CODE must be 6 digits').optional(),

  // TESTING ONLY: the pay-what-you-choose checkout creates the account at once, without a Plisio payment ($0 recorded,
  // no affiliate commission). Every other checkout rule still applies. Ignored in production (see freeCheckout below).
  FREE_CHECKOUT: z.enum(['true', 'false']).optional(),

  // B35: which proxies may set the client IP (X-Forwarded-For). "true" trusts every hop (only safe when the API is reachable ONLY through
  // the platform proxy, e.g. Render). A number = that many proxy hops, a comma separated list = those proxy addresses / CIDRs, "false" = none.
  TRUST_PROXY: z.string().default('true'),

  FRONTEND_URL: z.string().url(),
  CORS_ORIGINS: z.string().default('http://localhost:3000'),

  RESEND_API_KEY: z.string().optional().default(''),
  EMAIL_FROM: z.string().default('Perpetual Prop <no-reply@example.com>'),

  PLISIO_API_KEY: z.string().optional().default(''),
  PLISIO_BASE_URL: z.string().url().default('https://plisio.net/api/v1'),
  PUBLIC_API_URL: z.string().url(),

  HYPERLIQUID_REST_URL: z.string().url().default('https://api.hyperliquid.xyz'),
  HYPERLIQUID_WS_URL: z.string().default('wss://api.hyperliquid.xyz/ws'),
  LAUNCH_SYMBOLS: z.string().default('BTC,ETH'),
  // Trading is blocked when the order book (or the mark price) is older than this.
  // Spec (Risk V5.1 RE-11): Mark / Oracle must be <= 5000 ms old, BBO / L2 book must be <= 2000 ms old.
  // STALE_PRICE_MS is the base value for the Mark / Oracle limit. STALE_BOOK_MS / STALE_MARK_MS override it per data type.
  STALE_PRICE_MS: z.coerce.number().int().min(500).default(5000),
  STALE_BOOK_MS: z.coerce.number().int().min(500).default(2000),
  STALE_MARK_MS: z.coerce.number().int().min(500).optional(),
  // Spec: a mark price older than this shows the "Delayed" status (trading is still allowed until STALE_MARK_MS)
  DELAYED_MARK_MS: z.coerce.number().int().min(250).default(2000),
  // Spec (Trading V5.2 / Calculation V5.1 CE-10): hourly virtual funding is ON by default
  FUNDING_ENABLED: z.enum(['true', 'false']).default('true'),
  // Timeout for every Hyperliquid REST call
  HYPERLIQUID_TIMEOUT_MS: z.coerce.number().int().min(1000).default(8000),
  // Watchdog: reconnect when the Hyperliquid socket is silent for this long
  HYPERLIQUID_WS_SILENCE_MS: z.coerce.number().int().min(5000).default(20000),
  // Live prices pushed to browsers are coalesced per symbol to this interval.
  // Lowered from 250 ms to 100 ms so the browser never adds a visible delay on top of the Hyperliquid feed.
  WS_PUSH_INTERVAL_MS: z.coerce.number().int().min(50).default(100),
  // Subscribe to the Hyperliquid "bbo" channel (top of book on every block) in addition to "l2Book" (full depth, slower snapshots).
  // The best bid / ask shown and used for fills is then as fresh as the exchange itself.
  HYPERLIQUID_BBO_ENABLED: z.enum(['true', 'false']).default('true'),
  // Source-time freshness (B01): an exchange timestamp that jumps more than this far AHEAD of the normal feed delay is rejected as a future timestamp
  FEED_FUTURE_TOLERANCE_MS: z.coerce.number().int().min(100).default(1000),
  // TR-01 / TR-02: trusted offset (server clock minus exchange clock, ms) and its uncertainty. The uncertainty is ADDED to every source age.
  // Keep the server clock NTP-synchronised and measure both values before changing the defaults.
  FEED_CLOCK_OFFSET_MS: z.coerce.number().int().default(0),
  FEED_CLOCK_UNCERTAINTY_MS: z.coerce.number().int().min(0).default(0),
  // Hyperliquid sends NO source timestamp with the mark / oracle context. true = the receipt time of the websocket message (or the send time of
  // the REST request) is used as the reference-validation policy (owner approval required). false = the mark is UNVERIFIED and never fresh.
  // TR-01: when the variable is NOT set the exception is OFF in staging and production (it needs explicit owner approval there) and ON only
  // for local development and tests. Receipt age alone can never prove source age, see markReceiptTimePolicyApproved below.
  MARK_RECEIPT_TIME_POLICY_APPROVED: z.enum(['true', 'false']).optional(),
  // TR-01: only used under the approved receipt-time exception. A REST mark whose round trip (response time minus request send time) is longer than this
  // is rejected, because a slow request cannot prove how old the returned economic value is.
  MARK_RECEIPT_MAX_TRANSPORT_MS: z.coerce.number().int().min(100).default(1500),
  // TR-01: only used under the approved receipt-time exception. Maximum allowed distance (in basis points) between the mark and the oracle of the
  // same message, and between the mark and the book mid. Empty = the consistency check is OFF (the tolerance needs owner approval before use).
  MARK_REFERENCE_TOLERANCE_BPS: z.coerce.number().int().min(1).optional(),
  // RK-03: lifetime of the durable READY lease. The owner instance renews it; an expired, missing or unreadable lease denies new exposure and payouts.
  READINESS_LEASE_TTL_MS: z.coerce.number().int().min(5_000).default(30_000),
  READINESS_LEASE_RENEW_MS: z.coerce.number().int().min(1_000).default(10_000),
  // CL-02: optional owner-approved authoritative historical Oracle source (HTTPS endpoint). Empty = no provider is registered and a missing
  // historical Oracle stays PENDING (or is resolved through the dual-approved manual evidence workflow). Nothing is assumed to exist.
  FUNDING_ORACLE_PROVIDER_URL: z.string().url().optional(),
  FUNDING_ORACLE_PROVIDER_NAME: z.string().min(1).default('APPROVED_PROVIDER'),
  // CL-02: owner-approved tolerance (in basis points) between a provider value and any durable observation of the same market and hour. Empty = no comparison.
  FUNDING_ORACLE_TOLERANCE_BPS: z.coerce.number().int().min(1).optional(),
  // CL-03: first UTC hour (ISO string) that funding gap tracking must cover. Empty = the oldest known boundary / payment.
  FUNDING_MIGRATION_BASELINE: z.string().optional(),
  // CL-03: how many missing hours one replay run captures (a batch size, never a history cutoff)
  FUNDING_REPLAY_BATCH_HOURS: z.coerce.number().int().min(1).max(2000).default(72),
  // RK-02: closing-hour funding older than this raises an escalation (it never lets the reset finish by itself)
  RESET_HOLD_ESCALATION_MS: z.coerce.number().int().min(60000).default(1800000),
  // REST fallback for the mark / oracle context: how often it may run and how old the websocket mark must be before it runs
  CTX_POLL_INTERVAL_MS: z.coerce.number().int().min(1000).default(2000),
  CTX_POLL_WHEN_OLDER_THAN_MS: z.coerce.number().int().min(500).default(2500),
  // A subscribed symbol whose book / mark stream goes silent for this long (while the socket itself is alive) is re-subscribed
  SYMBOL_STALL_RESUBSCRIBE_MS: z.coerce.number().int().min(2000).default(3000),
  // Which value the "price" field of the public price feed carries: mid (book mid, default), last (last trade, like the Hyperliquid chart)
  // or mark (like the Hyperliquid header). The trading engine itself always uses the real book, this only changes what is DISPLAYED.
  PRICE_DISPLAY_SOURCE: z.enum(['mid', 'last', 'mark']).default('mid'),
  // How often resting limit / stop / TP / SL orders are checked against the live book
  ORDER_MATCHER_INTERVAL_MS: z.coerce.number().int().min(100).default(500),

  // Admin incident thresholds for a market data outage (Risk V5.1 RE-12): warning after 15 s, critical after 60 s
  FEED_OUTAGE_ADMIN_MS: z.coerce.number().int().min(1000).default(15_000),
  FEED_OUTAGE_CRITICAL_MS: z.coerce.number().int().min(1000).default(60_000),
  // Native Circle USDC on Arbitrum One (Calculation V5.1 INT-03). Used only to VERIFY payout receipts, never to sign.
  ARBITRUM_RPC_URL: z.string().default(''),
  ARBITRUM_CHAIN_ID: z.coerce.number().int().default(42161),
  USDC_ARBITRUM_ADDRESS: z.string().default('0xaf88d065e77c8cC2239327C5EDb3A432268e5831'),
  PAYOUT_CONFIRMATIONS: z.coerce.number().int().min(1).default(12),

  ENABLE_JOBS: boolFromString,
  DAILY_RESET_UTC_HOUR: z.coerce.number().int().min(0).max(23).default(0),

  SUPER_ADMIN_EMAIL: z.string().email().optional(),
  SUPER_ADMIN_PASSWORD: z.string().min(12).optional(),
});

const parsed = schema.safeParse({ ...process.env, APP_ENV: appEnv });

if (!parsed.success) {
  // Fail fast: a misconfigured server must not start.
  console.error('Invalid environment configuration:');
  console.error(JSON.stringify(parsed.error.flatten().fieldErrors, null, 2));
  process.exit(1);
}

export const env = parsed.data;
export const isProd = env.APP_ENV === 'production';
// Never in production, whatever the env says.
export const fixedLoginCode = isProd ? undefined : env.FIXED_LOGIN_CODE;
export const freeCheckout = !isProd && env.FREE_CHECKOUT === 'true';
export const launchSymbols = env.LAUNCH_SYMBOLS.split(',')
  .map((s) => s.trim().toUpperCase())
  .filter(Boolean);
export const corsOrigins = env.CORS_ORIGINS.split(',').map((s) => s.trim());

// Freshness limits (milliseconds). The mark price moves more slowly than the book on quiet
// markets, so by default it is allowed to be a little older than the book.
export const staleBookMs = env.STALE_BOOK_MS;
// Spec: a mark price that is 5 seconds old hard-pauses new price dependent operations.
export const staleMarkMs = env.STALE_MARK_MS ?? env.STALE_PRICE_MS;
export const delayedMarkMs = Math.min(env.DELAYED_MARK_MS, staleMarkMs);
export const fundingEnabled = env.FUNDING_ENABLED === 'true';
export const bboEnabled = env.HYPERLIQUID_BBO_ENABLED === 'true';
export const feedClockOffsetMs = env.FEED_CLOCK_OFFSET_MS;
export const feedClockUncertaintyMs = env.FEED_CLOCK_UNCERTAINTY_MS;
// TR-01: explicit value wins; without it the receipt-time exception is OFF everywhere except local development and tests.
export const markReceiptTimePolicyApproved =
  env.MARK_RECEIPT_TIME_POLICY_APPROVED !== undefined ? env.MARK_RECEIPT_TIME_POLICY_APPROVED === 'true' : env.APP_ENV === 'development' || env.APP_ENV === 'test';
export const markReceiptMaxTransportMs = env.MARK_RECEIPT_MAX_TRANSPORT_MS;
export const markReferenceToleranceBps = env.MARK_REFERENCE_TOLERANCE_BPS;
export const readinessLeaseTtlMs = env.READINESS_LEASE_TTL_MS;
export const readinessLeaseRenewMs = Math.min(env.READINESS_LEASE_RENEW_MS, Math.floor(env.READINESS_LEASE_TTL_MS / 2));

// Value for Fastify's trustProxy option (B35)
// A hop count is turned into a function (the first N proxies are trusted), the other forms are passed on as they are.
export const trustProxySetting: boolean | string[] | ((address: string, hop: number) => boolean) = (() => {
  const raw = env.TRUST_PROXY.trim();
  if (raw === 'true') return true;
  if (raw === 'false' || raw === '') return false;
  if (/^\d+$/.test(raw)) {
    const hops = Number(raw);
    return (_address: string, hop: number) => hop < hops;
  }
  return raw.split(',').map((s) => s.trim()).filter(Boolean);
})();