import Decimal from 'decimal.js';
import { bestAsk, bestBid, midPrice, type BookLevel, type BookSide, type BookSnapshot } from './orderbook';

// =====================================================================
// Pure L2 execution planner (Trading Engine V5.2 TE-01 / TE-02 / TE-03 / TE-04, Risk V5.1 RE-10).
//
//   * A BUY consumes the lowest asks first, a SELL consumes the highest bids first.
//   * VWAP = sum(price x qty) / sum(qty) over the consumed levels. No hidden spread, no fake slippage.
//   * Ordinary (manual) Market orders and ordinary Limit orders are ALL-OR-NONE: the full quantity must be available on
//     eligible levels, otherwise the order is rejected (Market) or stays pending (Limit). Never a partial opening fill.
//   * Manual price protection: EVERY consumed level AND the final VWAP must stay inside 0.5 percent of the fresh Mid
//     (BUY: <= Mid x 1.005, SELL: >= Mid x 0.995). A good VWAP never excuses one out-of-bound level.
//   * Protective Market exits and forced-risk exits may fill PARTIALLY (planPartialFill) and are not subject to the 0.5 percent guard.
//   * No database, no clock, no network.
// =====================================================================

export const PRICE_GUARD_PCT = new Decimal('0.005');

export type PlanFailure =
  // Crossed book, non positive price, negative size, unsorted levels
  | 'INVALID_MARKET_SNAPSHOT'
  // A Limit order cannot be filled in full at its price or better: the order stays PENDING (no fee, no fill)
  | 'LIMIT_FULL_DEPTH_UNAVAILABLE'
  // A manual market order would consume a level (or end with a VWAP) outside the 0.5 percent Mid bound
  | 'PRICE_PROTECTION_EXCEEDED';

export interface FullFillPlanOk {
  ok: true;
  // Consumed levels (price, size actually taken from that level), best price first
  levels: BookLevel[];
  size: Decimal;
  notional: Decimal;
  vwap: Decimal;
  mid: Decimal;
}

export interface FullFillPlanFail {
  ok: false;
  failure: PlanFailure;
  // Size that WOULD be eligible (inside the limit / guard) in this snapshot
  eligibleSize: Decimal;
  // The first consumed level that broke the price bound (PRICE_PROTECTION_EXCEEDED only)
  offendingPrice: Decimal | null;
  mid: Decimal | null;
}

export type FullFillPlan = FullFillPlanOk | FullFillPlanFail;

export interface PlanOptions {
  // Every consumed level must be at this price or better (BUY <= limit, SELL >= limit)
  limitPrice?: Decimal | null;
  // Manual 0.5 percent Mid protection on every consumed level and on the VWAP
  manualGuard?: boolean;
}

const ZERO = new Decimal(0);

// Integrity check of ONE book snapshot (spec section 04): positive prices, non negative sizes, sorted, not crossed.
export function validateBookIntegrity(book: BookSnapshot): boolean {
  const sorted = (levels: BookLevel[], desc: boolean) =>
    levels.every((l, i) => l.price.gt(0) && l.size.gte(0) && (i === 0 || (desc ? levels[i - 1].price.gt(l.price) : levels[i - 1].price.lt(l.price))));
  if (!sorted(book.bids, true) || !sorted(book.asks, false)) return false;
  const bid = bestBid(book);
  const ask = bestAsk(book);
  if (!bid || !ask) return false;
  return bid.lt(ask);
}

// Price bound of the manual guard: BUY upper bound, SELL lower bound.
export function guardBound(side: BookSide, mid: Decimal): Decimal {
  return side === 'BUY' ? mid.mul(new Decimal(1).plus(PRICE_GUARD_PCT)) : mid.mul(new Decimal(1).minus(PRICE_GUARD_PCT));
}

// Is one price inside the manual guard bound? Equality is allowed (Mid 100: ask 100.50 allowed, 100.60 rejected).
export const withinGuard = (side: BookSide, price: Decimal, mid: Decimal): boolean => (side === 'BUY' ? price.lte(guardBound(side, mid)) : price.gte(guardBound(side, mid)));

const levelsFor = (book: BookSnapshot, side: BookSide): BookLevel[] => (side === 'BUY' ? book.asks : book.bids);

const withinLimit = (side: BookSide, price: Decimal, limit: Decimal | null | undefined): boolean => !limit || (side === 'BUY' ? price.lte(limit) : price.gte(limit));

// Total size that can be consumed on levels that satisfy the limit price and (optionally) the manual guard.
// Levels are sorted best first, so the first level that fails ends the eligible part.
export function eligibleDepth(book: BookSnapshot, side: BookSide, opts: PlanOptions = {}): Decimal {
  const mid = midPrice(book);
  let total = ZERO;
  for (const level of levelsFor(book, side)) {
    if (!withinLimit(side, level.price, opts.limitPrice)) break;
    if (opts.manualGuard && (!mid || !withinGuard(side, level.price, mid))) break;
    total = total.plus(level.size);
  }
  return total;
}

// ALL-OR-NONE plan: the whole size on eligible levels, or a stable failure reason. Nothing is written here.
export function planFullFill(book: BookSnapshot, side: BookSide, size: Decimal, opts: PlanOptions = {}): FullFillPlan {
  const mid = midPrice(book);
  if (!validateBookIntegrity(book) || !mid) {
    return { ok: false, failure: 'INVALID_MARKET_SNAPSHOT', eligibleSize: ZERO, offendingPrice: null, mid };
  }

  const taken: BookLevel[] = [];
  let remaining = size;
  let notional = ZERO;
  let offendingPrice: Decimal | null = null;
  let guardBroke = false;

  for (const level of levelsFor(book, side)) {
    if (remaining.lte(0)) break;
    if (!withinLimit(side, level.price, opts.limitPrice)) break;
    if (opts.manualGuard && !withinGuard(side, level.price, mid)) {
      // A level that is needed but outside the bound rejects the WHOLE order, even when the VWAP would pass
      guardBroke = true;
      offendingPrice = level.price;
      break;
    }
    if (level.size.lte(0)) continue;
    const take = Decimal.min(remaining, level.size);
    taken.push({ price: level.price, size: take });
    notional = notional.plus(level.price.mul(take));
    remaining = remaining.minus(take);
  }

  if (remaining.gt(0)) {
    const eligibleSize = size.minus(remaining);
    // Manual orders report the price protection; limit orders (or an unguarded walk) report missing full depth
    if (opts.manualGuard && !opts.limitPrice) return { ok: false, failure: 'PRICE_PROTECTION_EXCEEDED', eligibleSize, offendingPrice, mid };
    return { ok: false, failure: guardBroke ? 'PRICE_PROTECTION_EXCEEDED' : 'LIMIT_FULL_DEPTH_UNAVAILABLE', eligibleSize, offendingPrice, mid };
  }

  const vwap = notional.div(size);
  // The final VWAP must be inside the same bound (cannot fail when every level passed, kept as a defensive second check)
  if (opts.manualGuard && !withinGuard(side, vwap, mid)) {
    return { ok: false, failure: 'PRICE_PROTECTION_EXCEEDED', eligibleSize: size, offendingPrice: vwap, mid };
  }
  return { ok: true, levels: taken, size, notional, vwap, mid };
}

export interface PartialFillPlan {
  levels: BookLevel[];
  size: Decimal;
  notional: Decimal;
  vwap: Decimal | null;
  // Part of the requested size that could NOT be filled in this snapshot
  residual: Decimal;
}

// Protective Market exits and forced-risk exits: take what the verified book offers (up to size), no price guard.
// With a limit price (never used for market-type exits) levels beyond the limit are left alone.
export function planPartialFill(book: BookSnapshot, side: BookSide, size: Decimal, limitPrice?: Decimal | null): PartialFillPlan {
  const taken: BookLevel[] = [];
  let remaining = size;
  let notional = ZERO;
  if (validateBookIntegrity(book)) {
    for (const level of levelsFor(book, side)) {
      if (remaining.lte(0)) break;
      if (!withinLimit(side, level.price, limitPrice)) break;
      if (level.size.lte(0)) continue;
      const take = Decimal.min(remaining, level.size);
      taken.push({ price: level.price, size: take });
      notional = notional.plus(level.price.mul(take));
      remaining = remaining.minus(take);
    }
  }
  const filled = size.minus(remaining);
  return { levels: taken, size: filled, notional, vwap: filled.gt(0) ? notional.div(filled) : null, residual: remaining };
}

// Rounds a size down to the lot step (the step 0 means "no step").
export const floorToStep = (value: Decimal, step: Decimal.Value): Decimal => {
  const s = new Decimal(step);
  return s.gt(0) ? value.div(s).floor().mul(s) : value;
};

// ---------------------------------------------------------------------
// Shared depth allocation (TE-26): several virtual orders that are evaluated against the SAME snapshot must not claim the
// same depth twice. The caller keeps one allocator per (symbol, snapshot) and asks it for the book that is still free.
// Allocation order is deterministic: the caller processes orders oldest first.
// ---------------------------------------------------------------------

export class DepthAllocator {
  private consumed = new Map<string, Decimal>();

  constructor(
    public readonly symbol: string,
    // Sequence number of the book snapshot this allocator belongs to
    public readonly snapshotSeq: number,
  ) {}

  private key(side: BookSide, price: Decimal) {
    return `${side}:${price.toFixed()}`;
  }

  // The snapshot with the already claimed size removed from every level.
  remainingBook(book: BookSnapshot): BookSnapshot {
    const reduce = (levels: BookLevel[], side: BookSide) =>
      levels
        .map((l) => ({ price: l.price, size: Decimal.max(0, l.size.minus(this.consumed.get(this.key(side, l.price)) ?? 0)) }))
        .filter((l) => l.size.gt(0));
    return { ...book, bids: reduce(book.bids, 'SELL'), asks: reduce(book.asks, 'BUY') };
  }

  // Marks the consumed levels of one committed fill as taken.
  claim(side: BookSide, levels: BookLevel[]) {
    for (const l of levels) {
      const k = this.key(side, l.price);
      this.consumed.set(k, (this.consumed.get(k) ?? ZERO).plus(l.size));
    }
  }
}