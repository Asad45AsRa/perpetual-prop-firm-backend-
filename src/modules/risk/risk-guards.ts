import Decimal from 'decimal.js';

// =====================================================================
// Pure account-level safety helpers (no database, no network, no clock).
//
//   1. Idempotency key reuse   : the same key must always describe the same order.
//   2. Duplicate order burst   : an identical order sent again within a very short window (double click) is refused.
//   3. Risk usage level        : how much of the daily / static loss allowance is already used.
//
// The database work around these rules lives in trading/order-safety.ts and risk/risk.service.ts.
// =====================================================================

type DecimalLike = { toString(): string };

const toDecimal = (v: DecimalLike | null | undefined): Decimal | null => (v === null || v === undefined ? null : new Decimal(v.toString()));

// Two optional decimals are equal when both are missing or both hold the same value.
function sameDecimal(a: DecimalLike | null | undefined, b: DecimalLike | null | undefined): boolean {
  const x = toDecimal(a);
  const y = toDecimal(b);
  if (!x || !y) return !x && !y;
  return x.eq(y);
}

// The parts of an order that define what the trader asked for.
export interface OrderShape {
  symbol: string;
  side: string;
  type: string;
  size: DecimalLike | null;
  limitPrice: DecimalLike | null;
  triggerPrice: DecimalLike | null;
  // The EFFECTIVE reduce-only flag (take-profit and stop-loss orders are always reduce-only)
  reduceOnly: boolean;
  postOnly: boolean;
  closePosition: boolean;
}

// ---------------------------------------------------------------------
// 1) Idempotency key reuse
// ---------------------------------------------------------------------

// Names of the fields that differ between the order stored under an idempotency key and the order that arrives with the same key.
// An empty list means the request is a genuine retry. The size is only compared for plain entries: the engine caps the size of
// reduce-only and full-position orders to the open position, so the stored size of those can legitimately differ from the request.
export function orderPayloadDiff(existing: OrderShape, incoming: OrderShape): string[] {
  const diff: string[] = [];
  if (existing.symbol.toUpperCase() !== incoming.symbol.toUpperCase()) diff.push('symbol');
  if (existing.side !== incoming.side) diff.push('side');
  if (existing.type !== incoming.type) diff.push('type');
  if (existing.reduceOnly !== incoming.reduceOnly) diff.push('reduceOnly');
  if (existing.postOnly !== incoming.postOnly) diff.push('postOnly');
  if (existing.closePosition !== incoming.closePosition) diff.push('closePosition');
  if (!sameDecimal(existing.limitPrice, incoming.limitPrice)) diff.push('limitPrice');
  if (!sameDecimal(existing.triggerPrice, incoming.triggerPrice)) diff.push('triggerPrice');
  if (!incoming.reduceOnly && !incoming.closePosition && !sameDecimal(existing.size, incoming.size)) diff.push('size');
  return diff;
}

// ---------------------------------------------------------------------
// 2) Duplicate order burst
// ---------------------------------------------------------------------

export interface RecentOrder extends OrderShape {
  id: string;
  // Epoch milliseconds
  createdAtMs: number;
}

// Hard ceiling of the window, so a wrong admin value can never block ordinary trading
export const MAX_DUPLICATE_WINDOW_MS = 10_000;

// Admin setting to a safe window in milliseconds. 0 (or anything that is not a positive number) switches the guard off.
export function normalizeDuplicateWindow(value: unknown): number {
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.min(Math.floor(n), MAX_DUPLICATE_WINDOW_MS);
}

// Strict comparison: every field of the two orders is the same, the size included.
export function isSameOrder(a: OrderShape, b: OrderShape): boolean {
  return (
    a.symbol.toUpperCase() === b.symbol.toUpperCase() &&
    a.side === b.side &&
    a.type === b.type &&
    a.reduceOnly === b.reduceOnly &&
    a.postOnly === b.postOnly &&
    a.closePosition === b.closePosition &&
    sameDecimal(a.limitPrice, b.limitPrice) &&
    sameDecimal(a.triggerPrice, b.triggerPrice) &&
    sameDecimal(a.size, b.size)
  );
}

export interface BurstDuplicate {
  order: RecentOrder;
  ageMs: number;
  retryAfterMs: number;
}

// The newest recent order that is identical to the incoming one and still inside the window (null = no duplicate).
// A small negative age (the database clock runs slightly ahead of this server) counts as "just now".
export function findBurstDuplicate(recent: RecentOrder[], incoming: OrderShape, nowMs: number, windowMs: number): BurstDuplicate | null {
  if (windowMs <= 0) return null;
  let best: BurstDuplicate | null = null;
  for (const order of recent) {
    const ageMs = Math.max(0, nowMs - order.createdAtMs);
    if (ageMs > windowMs) continue;
    if (!isSameOrder(order, incoming)) continue;
    if (!best || ageMs < best.ageMs) best = { order, ageMs, retryAfterMs: Math.max(0, windowMs - ageMs) };
  }
  return best;
}

// ---------------------------------------------------------------------
// 3) Risk usage level
// ---------------------------------------------------------------------

export type RiskLevel = 'SAFE' | 'CAUTION' | 'WARNING' | 'CRITICAL' | 'BREACHED';

// Percent of the allowance that is used up when each level starts
export const RISK_LEVEL_THRESHOLDS = { caution: 50, warning: 75, critical: 90 } as const;

export interface RiskUsageInput {
  // Loss since the UTC day start and the daily allowance (both in dollars, loss is 0 when in profit)
  dailyLoss: Decimal;
  dailyAllowance: Decimal;
  // Loss below the Starting Trading Power and the static drawdown limit (both in dollars)
  drawdown: Decimal;
  drawdownLimit: Decimal;
}

export interface RiskUsage {
  // 0 to 100: how much of each allowance is used
  dailyUsedPct: Decimal;
  staticUsedPct: Decimal;
  // The larger of the two (the rule that is closer to failing the account)
  usedPct: Decimal;
  binding: 'DAILY_LOSS' | 'MAX_DRAWDOWN';
  level: RiskLevel;
}

const HUNDRED = new Decimal(100);

// A used share of 100 means the equity has reached the floor, which is exactly the hard breach condition.
function usedShare(used: Decimal, capacity: Decimal): Decimal {
  if (capacity.lte(0)) return HUNDRED;
  return Decimal.min(HUNDRED, Decimal.max(0, used.div(capacity).mul(HUNDRED)));
}

export function levelOf(usedPct: Decimal): RiskLevel {
  if (usedPct.gte(100)) return 'BREACHED';
  if (usedPct.gte(RISK_LEVEL_THRESHOLDS.critical)) return 'CRITICAL';
  if (usedPct.gte(RISK_LEVEL_THRESHOLDS.warning)) return 'WARNING';
  if (usedPct.gte(RISK_LEVEL_THRESHOLDS.caution)) return 'CAUTION';
  return 'SAFE';
}

export function riskUsage(input: RiskUsageInput): RiskUsage {
  const dailyUsedPct = usedShare(input.dailyLoss, input.dailyAllowance);
  const staticUsedPct = usedShare(input.drawdown, input.drawdownLimit);
  // On a tie the static rule is reported, the same tie rule as the floors
  const staticBinds = staticUsedPct.gte(dailyUsedPct);
  const usedPct = staticBinds ? staticUsedPct : dailyUsedPct;
  return { dailyUsedPct, staticUsedPct, usedPct, binding: staticBinds ? 'MAX_DRAWDOWN' : 'DAILY_LOSS', level: levelOf(usedPct) };
}