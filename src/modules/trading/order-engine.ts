import type { Market, Order, OrderSide, OrderStatus, OrderType, PositionSide, Prisma, TimeInForce } from '@prisma/client';
import { randomUUID } from 'crypto';
import type { Tx } from '../../config/prisma';
import { ApiError } from '../../utils/api-error';
import { sha256 } from '../../utils/crypto';
import { Decimal, toD, ZERO } from '../../utils/decimal';
import { postLedgerEntry } from '../ledger/ledger.service';
import { staleBookMs, staleMarkMs } from '../../config/env';
import { bookAgesOf, currentFeedClock } from '../markets/feed-freshness';
import { priceFeed } from '../markets/price-feed';
import { getSetting } from '../settings/settings.service';
import { resolveMark } from './account-snapshot';
import { recordAccountEvent } from './account-events';
import { applyFill, initialMargin, scaleMarginOnReduce } from './engine/calculations';
import { stableCodeOf } from './engine/error-codes';
import { checkNewExposure, computeMetrics, symbolSideNotional, type Leg, type WorkingExposure } from './engine/exposure';
import { DepthAllocator, floorToStep, planFullFill, planPartialFill, validateBookIntegrity, type FullFillPlanOk, type PartialFillPlan } from './engine/execution';
import { feeAmount, resolveFeeRate, roundLedger, type LiquidityKind } from './engine/fees';
import { isBookMarketable, isTriggered, type Quote, type TriggerOrderType } from './engine/matching';
import { isDivergenceExceeded, maxNotionalByLiquidity, ORDER_RATE_PER_MINUTE, ORDER_RATE_PER_SECOND, residualTooSmall } from './engine/market-policy';
import { bestAsk, bestBid, levelsToJson, type BookLevel, type BookSnapshot } from './engine/orderbook';
import { classifyOrder, closingLegOf, openingSideOf, type Classification } from './engine/positions';
import { protectiveSchedule, validateBracketLeg, type ProtectiveChildType } from './engine/protective';
import { checkPrice, checkSize } from './engine/validation';
import { maxOpeningNotional, maxQtyOf } from './engine/capacity';
import { computeFloors, isHardBreach, type RiskFloors } from '../risk/risk-rules';
import { rulesOf } from '../risk/account-rules';
import { assertNoCrossAccountHedge } from '../risk/abuse-guard';
import { accountRecoveryGate, durableReadinessVerdict, isTradingReady, readinessSnapshot } from '../risk/readiness';

// =====================================================================
// Transactional order engine (the only code that creates fills and moves positions).
// Trading Engine V5.2 / Risk V5.1 / Calculation V5.1.
//
// Rules that every path follows:
//  1. The account row is locked first, so orders of one account run one at a time.
//  2. All validation happens BEFORE any write. A rejected order leaves the transaction clean (no fee, no fill, no reservation).
//  3. EXECUTION PRICE = the ordered L2 book (TE-01 / TE-02). A BUY consumes the lowest asks, a SELL the highest bids and the fill
//     price is the level weighted VWAP. The MARK is used for triggers, PnL and risk only, the ORACLE for funding and the backstop,
//     candles never prove a fill.
//  4. Ordinary Market and Limit orders are ALL-OR-NONE. A Market order that cannot be filled in full inside the manual 0.5 percent
//     Mid bound (every consumed level AND the VWAP) is rejected. A Limit order without full price-qualified depth stays PENDING.
//     Only protective Market exits and forced-risk exits may fill in partial slices.
//  5. Balance changes only through the ledger (realized PnL and fee per fill).
//  6. Cross margin, ONE-WAY only: one net position per symbol. New-entry capacity =
//     max(0, min(balance, equity) - used margin - pending margin - holds), equity includes confirmed unbooked liabilities.
//  7. An opening fill is rejected (WOULD_BREACH) when its entry fee would put the equity at or below the daily / static floor.
//  8. An order that opens the opposite side of a market another account of the same trader holds is rejected (CROSS_ACCOUNT_HEDGE).
//  9. A retried request (same clientOrderId) always returns the original order, even if the account was locked in the meantime.
// 10. TP / SL: reduce-only, typed MARKET or LIMIT, linked in an OCO group, armed only after the entry fill committed.
// =====================================================================

export type PlaceableType = 'MARKET' | 'LIMIT' | 'STOP_MARKET' | 'STOP_LIMIT' | 'TAKE_PROFIT' | 'STOP_LOSS';
export const ACTIVE_STATUSES = ['NEW', 'PARTIALLY_FILLED'] as const;
const EXIT_TYPES: OrderType[] = ['TAKE_PROFIT', 'STOP_LOSS'];
const isExit = (t: OrderType) => EXIT_TYPES.includes(t);

export interface PriceInput {
  mid: Decimal;
  bid: Decimal | null;
  ask: Decimal | null;
}

// One protective leg sent together with an entry (V5.2 section 4). Inactive until the entry fill commits.
export interface BracketLegParams {
  type: ProtectiveChildType;
  trigger: Decimal;
  // Minimum SELL (long) / maximum BUY (short) price of a LIMIT child
  limit?: Decimal | null;
}
export interface BracketParams {
  takeProfit?: BracketLegParams | null;
  stopLoss?: BracketLegParams | null;
}

export interface OrderParams {
  accountId: string;
  symbol: string;
  side: OrderSide;
  type: PlaceableType;
  // Required except for "close the whole position" exits
  size?: Decimal | null;
  // Exit that always closes the entire current position
  closePosition?: boolean;
  limitPrice?: Decimal | null;
  triggerPrice?: Decimal | null;
  leverage: number;
  reduceOnly: boolean;
  postOnly?: boolean;
  // Only GTC exists in v1 (IOC / FOK are not enabled); resting limit orders expire at expiresAt
  timeInForce?: TimeInForce;
  expiresAt?: Date | null;
  // One-way mode: kept for older clients, the leg of a reduce-only order is always derived from its side
  positionSide?: PositionSide | null;
  clientOrderId?: string;
  // Risk engine closes: skips account / margin / halt checks (the order still needs a fresh verified book)
  force?: boolean;
  // Deprecated (V5.1): a price override can no longer create a fill. Kept so existing callers still compile.
  priceOverride?: PriceInput;
  // Modify = place the replacement and cancel this order in the same transaction
  replaceOrderId?: string;
  // TAKE_PROFIT / STOP_LOSS child family. MARKET (default) = partial L2 slices with retries, LIMIT = all-or-none or pending.
  exitExecution?: ProtectiveChildType;
  // Optional TP / SL intents of an entry order (stored inactive, armed when the entry fills)
  bracket?: BracketParams | null;
  // The trader confirmed a disclosed atypical TP / SL setup (trigger already active / inverted)
  acknowledgeAtypicalBracket?: boolean;
  // Optimistic account version the client saw (AccountEvent seq). A different value rejects with ACCOUNT_VERSION_CHANGED.
  expectedAccountVersion?: number;
  // Maximum quantity of the preview the trader confirmed. A larger size is rejected with ORDER_CAPACITY_EXCEEDED.
  expectedMaxQty?: Decimal | null;
}

export interface OrderResult {
  order: Order;
  fills: Prisma.FillGetPayload<object>[];
  duplicate: boolean;
}

// Locks the account row until the transaction ends. Orders for the same account are processed one
// at a time, which prevents wrong balances and duplicate trades even with concurrent requests.
export async function lockAccount(tx: Tx, accountId: string) {
  await tx.$queryRaw`SELECT id FROM "TradingAccount" WHERE id = ${accountId}::uuid FOR UPDATE`;
}

// Rejections carry the stable specification code in details.stableCode when the legacy code has a spec name.
const reject = (code: string, message: string, details?: unknown): never => {
  const stableCode = stableCodeOf(code);
  const base = details && typeof details === 'object' ? (details as Record<string, unknown>) : {};
  throw ApiError.unprocessable(code, message, stableCode && stableCode !== code ? { ...base, stableCode } : details);
};

// ------------------------------- state ---------------------------------

interface PosRow {
  id: string;
  marketId: string;
  symbol: string;
  side: PositionSide;
  size: Decimal;
  entryPrice: Decimal;
  margin: Decimal;
  leverage: number;
  markPrice: Decimal;
  // Maximum leverage the symbol permits (maintenance margin input)
  maxLeverage: number;
}

export interface EngineState {
  balance: Decimal;
  mode: 'ONE_WAY' | 'HEDGE';
  // Gross exposure cap as a multiple of CURRENT equity (plan setting: 10, Instant 3), read from the immutable rule snapshot
  grossMultiple: number;
  // Owner of the account (cross-account hedge guard)
  userId: string;
  // Daily / static equity floors of the account (pre-trade breach check)
  floors: RiskFloors;
  // Every open leg of the account (all markets)
  rows: PosRow[];
  // Working opening orders that reserve margin (without the ignored ones)
  working: WorkingExposure[];
  // Confirmed unbooked funding debits (deducted from equity) and approved holds (deducted from free margin)
  liabilities: Decimal;
  holds: Decimal;
  settings: Awaited<ReturnType<typeof getSetting<'trading'>>>;
}

export async function loadState(tx: Tx, accountId: string, ignore: ReadonlySet<string>): Promise<EngineState> {
  const [account, positions, orders, settings, pendingFunding, activeHolds] = await Promise.all([
    tx.tradingAccount.findUniqueOrThrow({
      where: { id: accountId },
      include: { plan: true },
    }),
    tx.position.findMany({ where: { accountId, size: { gt: 0 } }, include: { market: { select: { symbol: true, maxLeverage: true } } } }),
    tx.order.findMany({
      where: { accountId, status: { in: [...ACTIVE_STATUSES] }, reservedMargin: { gt: 0 }, id: { notIn: [...ignore] } },
      include: { market: { select: { symbol: true } } },
    }),
    getSetting('trading'),
    tx.fundingPayment.findMany({ where: { accountId, appliedAt: null, amount: { lt: 0 } }, select: { amount: true } }),
    tx.accountHold.findMany({ where: { accountId, status: 'ACTIVE' }, select: { amount: true } }),
  ]);

  // Rules come from the immutable snapshot of the account, never from the live plan row (Risk V5.1 RE-03)
  const rules = rulesOf(account);
  return {
    balance: toD(account.balance),
    mode: account.positionMode,
    grossMultiple: rules.grossExposureMultiple,
    userId: account.userId,
    floors: computeFloors({
      startingBalance: toD(account.startingBalance),
      dayStartBalance: toD(account.dayStartBalance),
      dailyLossPct: rules.dailyLossPct,
      maxDrawdownPct: rules.maxDrawdownPct,
    }),
    rows: positions.map((p) => ({
      id: p.id,
      marketId: p.marketId,
      symbol: p.market.symbol,
      side: p.side,
      size: toD(p.size),
      entryPrice: toD(p.entryPrice),
      margin: toD(p.margin),
      leverage: p.leverage,
      markPrice: toD(p.markPrice),
      maxLeverage: p.market.maxLeverage,
    })),
    working: orders.map((o) => ({
      marketKey: o.market.symbol,
      side: openingSideOf(o.side),
      remaining: toD(o.size).minus(toD(o.filledSize)),
      price: toD(o.limitPrice ?? 0),
      reserved: toD(o.reservedMargin),
    })),
    liabilities: pendingFunding.reduce((s, f) => s.plus(toD(f.amount ?? 0).abs()), ZERO),
    holds: activeHolds.reduce((s, h) => s.plus(toD(h.amount)), ZERO),
    settings,
  };
}

export const rowKey = (marketId: string, side: PositionSide) => `${marketId}:${side}`;

// Legs of the whole account with their marks. The traded market uses the given mark.
export function legsFromRows(rows: PosRow[], thisSymbol: string, thisMark: Decimal): Leg[] {
  return rows.map((r) => ({
    marketKey: r.symbol,
    side: r.side,
    size: r.size,
    entryPrice: r.entryPrice,
    mark: r.symbol === thisSymbol ? thisMark : resolveMark(r.symbol, r.markPrice),
    margin: r.margin,
    maxLeverage: r.maxLeverage,
  }));
}

// Margin + fee buffer held for the unfilled opening part of a resting order.
export function reservationFor(remaining: Decimal, price: Decimal, leverage: number, takerRate: Decimal): Decimal {
  const notional = remaining.mul(price);
  return notional.div(leverage).plus(notional.mul(takerRate)).toDecimalPlaces(8, Decimal.ROUND_UP);
}

// ------------------------------ execution ------------------------------

interface Execution {
  size: Decimal;
  notional: Decimal;
  // The execution price: the level weighted VWAP of the consumed L2 levels (or the verified backstop reference price)
  price: Decimal;
  liquidity: LiquidityKind;
  levels: BookLevel[];
  bookTime: number | null;
  mark: Decimal;
  // True for a backstop reference settlement (not an L2 fill)
  synthetic: boolean;
  // Immutable market snapshot behind the fill, unique attempt id of a retried / forced slice and the maker / taker reason
  snapshotId?: string | null;
  attemptId?: string | null;
  classification?: string;
}

interface Residual {
  // Size that keeps resting after this fill
  remaining: Decimal;
  price: Decimal;
}

interface SettleOptions {
  afterStatus: OrderStatus;
  residual: Residual | null;
  triggeredAt?: Date | null;
  cancelReason?: string | null;
  // False for forced closes by the risk engine
  enforce: boolean;
  ignoreOrderIds?: ReadonlySet<string>;
}

// Opening part of a size, given the legs after the current fill.
function openingPortion(state: EngineState, order: Order, marketId: string, rowsAfter: Map<string, PosRow>, size: Decimal): Decimal {
  if (order.reduceOnly || size.lte(0)) return ZERO;
  const long = rowsAfter.get(rowKey(marketId, 'LONG'));
  const short = rowsAfter.get(rowKey(marketId, 'SHORT'));
  const cls = classifyOrder(
    'ONE_WAY',
    order.side,
    order.positionSide,
    long ? { side: 'LONG', size: long.size } : null,
    short ? { side: 'SHORT', size: short.size } : null,
    size,
  );
  return cls.openSize;
}

// Pre-trade exposure check shared by fills and by resting-order placement. Throws on rejection.
function enforceExposure(args: {
  state: EngineState;
  market: Market;
  thisMark: Decimal;
  balanceAfter: Decimal;
  rowsAfter: PosRow[];
  workingBefore: WorkingExposure[];
  workingAfter: WorkingExposure[];
  openSide: PositionSide;
  // True for a fill (the entry fee is known): reject when the equity after the fee would be at or below a risk floor
  checkBreach: boolean;
}) {
  const { state, market, thisMark } = args;
  const legsBefore = legsFromRows(state.rows, market.symbol, thisMark);
  const legsAfter = legsFromRows(args.rowsAfter, market.symbol, thisMark);
  const extras = { liabilities: state.liabilities, holds: state.holds };

  const before = computeMetrics(state.balance, legsBefore, args.workingBefore, extras);
  const after = computeMetrics(args.balanceAfter, legsAfter, args.workingAfter, extras);

  const rejection = checkNewExposure({
    before,
    after,
    grossMultiple: state.grossMultiple,
    symbolSideNotionalAfter: symbolSideNotional(legsAfter, args.workingAfter, market.symbol, args.openSide),
    symbolSideCap: market.maxNotionalUsd ? toD(market.maxNotionalUsd) : null,
    increasesExposure: true,
  });
  if (!rejection) {
    // Predictable fee-induced breach: the account would fail on the spot, so the opening order is refused (spec TC-020 / TC-080)
    if (args.checkBreach && isHardBreach(after.equity, state.floors)) {
      reject('WOULD_BREACH', 'This order would take the account to its daily or static loss limit', {
        equityAfter: after.equity.toFixed(8),
        effectiveFloor: state.floors.effectiveFloor.toFixed(8),
        bindingRule: state.floors.bindingRule,
      });
    }
    return;
  }

  const messages = {
    POSITION_CAP: `Position limit for ${market.symbol} would be exceeded`,
    GROSS_EXPOSURE_CAP: `Total exposure would exceed ${state.grossMultiple}x your equity`,
    INSUFFICIENT_MARGIN: 'Not enough margin capacity for this order',
  } as const;
  reject(rejection, messages[rejection], {
    marginCapacity: before.availableMargin.toFixed(6),
    marginCapacityAfter: after.marginCapacityRaw.toFixed(6),
    grossExposure: after.grossWithOrders.toFixed(2),
    equity: after.equity.toFixed(8),
  });
}

// Digest of one fill for the forensic audit trail (order, snapshot, every consumed level, fee).
const digestOf = (orderId: string, exec: Execution, fee: Decimal) =>
  sha256([orderId, exec.snapshotId ?? '', exec.size.toFixed(), exec.notional.toFixed(), fee.toFixed(), JSON.stringify(levelsToJson(exec.levels))].join('|'));

// Books ONE execution against the account: fill row, position rows, ledger, order status.
// Every check runs before the first write.
async function settle(tx: Tx, order: Order, market: Market, exec: Execution, opts: SettleOptions) {
  const ignore = new Set<string>([order.id, ...(opts.ignoreOrderIds ?? [])]);
  const state = await loadState(tx, order.accountId, ignore);

  const marketRows = await tx.position.findMany({ where: { accountId: order.accountId, marketId: market.id } });
  const rowBySide = new Map(marketRows.map((r) => [r.side, r]));
  const longRow = rowBySide.get('LONG');
  const shortRow = rowBySide.get('SHORT');
  const toLeg = (r?: (typeof marketRows)[number]) => (r && toD(r.size).gt(0) ? { side: r.side, size: toD(r.size) } : null);

  // One-way: an order reduces the opposite net position first and opens only the remainder
  const cls: Classification = classifyOrder('ONE_WAY', order.side, order.positionSide, toLeg(longRow), toLeg(shortRow), exec.size);
  if (cls.exceedsLeg) reject('REDUCE_ONLY_EXCESS', 'Order is larger than the position it would reduce');
  if (order.reduceOnly && cls.openSize.gt(0)) reject('REDUCE_ONLY', 'Reduce-only order would not reduce a position');

  const feeRate = resolveFeeRate({
    marketType: market.marketType,
    liquidity: exec.liquidity,
    schedule: state.settings.fees,
    makerOverride: market.makerFeeRate,
    takerOverride: market.takerFeeRate,
  });
  // The fee is charged on the ACTUAL executed notional (sum of price x quantity of the consumed levels)
  const fee = feeAmount(exec.notional, feeRate);
  const price = exec.price;
  const leverage = order.leverage;

  // ---- new state of the touched legs (not written yet) ----
  let realized = ZERO;
  const next = new Map<string, { size: Decimal; entry: Decimal; margin: Decimal; leverage: number; existed: boolean; wasOpen: boolean }>();

  if (cls.closeSide) {
    const row = cls.closeSide === 'LONG' ? longRow! : shortRow!;
    const size = toD(row.size);
    const result = applyFill({ side: row.side, size, entryPrice: toD(row.entryPrice) }, order.side, cls.closeSize, price);
    realized = realized.plus(result.realizedPnl);
    const newSize = size.minus(cls.closeSize);
    next.set(cls.closeSide, {
      size: newSize,
      entry: toD(row.entryPrice),
      margin: scaleMarginOnReduce(toD(row.margin), size, newSize),
      leverage: row.leverage,
      existed: true,
      wasOpen: true,
    });
  }
  if (cls.openSide) {
    const row = cls.openSide === 'LONG' ? longRow : shortRow;
    const wasOpen = !!row && toD(row.size).gt(0);
    const result = applyFill(wasOpen ? { side: row!.side, size: toD(row!.size), entryPrice: toD(row!.entryPrice) } : null, order.side, cls.openSize, price);
    next.set(cls.openSide, {
      size: result.position!.size,
      entry: result.position!.entryPrice,
      margin: (wasOpen ? toD(row!.margin) : ZERO).plus(initialMargin(cls.openSize.mul(price), leverage)),
      leverage,
      existed: !!row,
      wasOpen,
    });
  }
  const realizedPnl = roundLedger(realized);

  // ---- checks (only when exposure grows) ----
  if (cls.openSize.gt(0) && opts.enforce && cls.openSide) {
    const legCount = state.rows.length + (next.get(cls.openSide)!.wasOpen ? 0 : 1);
    if (legCount > state.settings.maxPositionLegs) {
      reject('OPEN_POSITION_LIMIT', `At most ${state.settings.maxPositionLegs} open positions are allowed`);
    }

    // Account rows after this fill
    const afterMap = new Map(state.rows.map((r) => [rowKey(r.marketId, r.side), r]));
    for (const [side, n] of next) {
      const key = rowKey(market.id, side as PositionSide);
      if (n.size.lte(0)) afterMap.delete(key);
      else {
        const old = afterMap.get(key);
        afterMap.set(key, {
          id: old?.id ?? 'new',
          marketId: market.id,
          symbol: market.symbol,
          side: side as PositionSide,
          size: n.size,
          entryPrice: n.entry,
          margin: n.margin,
          leverage: n.leverage,
          markPrice: exec.mark,
          maxLeverage: market.maxLeverage,
        });
      }
    }

    const takerRate = resolveFeeRate({ marketType: market.marketType, liquidity: 'TAKER', schedule: state.settings.fees, makerOverride: market.makerFeeRate, takerOverride: market.takerFeeRate });
    const residualOpen = opts.residual ? openingPortion(state, order, market.id, afterMap, opts.residual.remaining) : ZERO;
    const residualExposure: WorkingExposure[] = residualOpen.gt(0)
      ? [
          {
            marketKey: market.symbol,
            side: openingSideOf(order.side),
            remaining: residualOpen,
            price: opts.residual!.price,
            reserved: reservationFor(residualOpen, opts.residual!.price, leverage, takerRate),
          },
        ]
      : [];
    const ownBefore: WorkingExposure[] = toD(order.reservedMargin).gt(0)
      ? [
          {
            marketKey: market.symbol,
            side: openingSideOf(order.side),
            remaining: toD(order.size).minus(toD(order.filledSize)),
            price: toD(order.limitPrice ?? 0),
            reserved: toD(order.reservedMargin),
          },
        ]
      : [];

    // No hedging between the trader's own accounts (the opposite side of this market is open in another account)
    await assertNoCrossAccountHedge(tx, { userId: state.userId, accountId: order.accountId, marketId: market.id, symbol: market.symbol, openSide: cls.openSide });
    enforceExposure({
      state,
      market,
      thisMark: exec.mark,
      balanceAfter: state.balance.plus(realizedPnl).minus(fee),
      rowsAfter: [...afterMap.values()],
      workingBefore: [...state.working, ...ownBefore],
      workingAfter: [...state.working, ...residualExposure],
      openSide: cls.openSide,
      checkBreach: true,
    });
  }

  // ---------------------------- writes ----------------------------
  const dbPrice = price.toDecimalPlaces(10, order.side === 'BUY' ? Decimal.ROUND_UP : Decimal.ROUND_DOWN);
  const rulesVersion = `${state.settings.rulesVersion}/${market.riskTierVersion}${exec.synthetic ? '+backstop' : ''}`;

  const fill = await tx.fill.create({
    data: {
      orderId: order.id,
      accountId: order.accountId,
      marketId: market.id,
      side: order.side,
      price: dbPrice.toFixed(),
      size: exec.size.toFixed(),
      fee: fee.toFixed(),
      realizedPnl: realizedPnl.toFixed(),
      liquidity: exec.liquidity,
      feeRate: feeRate.toFixed(),
      positionSide: order.positionSide ?? cls.openSide ?? cls.closeSide,
      bookLevels: levelsToJson(exec.levels),
      bookTime: exec.bookTime ? new Date(exec.bookTime) : null,
      rulesVersion,
      attemptId: exec.attemptId ?? null,
      snapshotId: exec.snapshotId ?? null,
      classification: exec.classification ?? null,
      eventDigest: digestOf(order.id, exec, fee),
    },
  });

  for (const [side, n] of next) {
    const data = {
      size: n.size.toFixed(),
      entryPrice: n.entry.toDecimalPlaces(10).toFixed(),
      markPrice: exec.mark.toFixed(),
      margin: n.margin.toDecimalPlaces(8, Decimal.ROUND_UP).toFixed(),
      leverage: n.leverage,
      liquidationPrice: null,
      status: n.size.gt(0) ? ('OPEN' as const) : ('CLOSED' as const),
    };
    await tx.position.upsert({
      where: { accountId_marketId_side: { accountId: order.accountId, marketId: market.id, side: side as PositionSide } },
      create: { accountId: order.accountId, marketId: market.id, side: side as PositionSide, ...data },
      // A position opened from flat starts a new epoch (funding uses the quantity of the epoch at the hour boundary)
      update: n.wasOpen ? data : { ...data, openedAt: new Date(), epoch: { increment: 1 } },
    });
  }

  // Balance changes ONLY through the ledger
  if (!realizedPnl.isZero()) {
    await postLedgerEntry(tx, {
      accountId: order.accountId,
      type: 'REALIZED_PNL',
      amount: realizedPnl,
      refType: 'fill',
      refId: fill.id,
      idempotencyKey: `fill:${fill.id}:pnl`,
    });
  }
  if (fee.gt(0)) {
    await postLedgerEntry(tx, {
      accountId: order.accountId,
      type: 'FEE',
      amount: fee.negated(),
      refType: 'fill',
      refId: fill.id,
      idempotencyKey: `fill:${fill.id}:fee`,
    });
  }

  // Order: filled quantity, average price, status and the margin still reserved
  const oldFilled = toD(order.filledSize);
  const newFilled = oldFilled.plus(exec.size);
  const avg = toD(order.avgFillPrice ?? 0).mul(oldFilled).plus(price.mul(exec.size)).div(newFilled);

  let reserved = ZERO;
  if (opts.residual && !order.reduceOnly && ACTIVE_STATUSES.includes(opts.afterStatus as 'NEW')) {
    // Legs of this market after the fill: untouched legs stay as they are
    const afterRows = new Map<string, PosRow>(state.rows.filter((r) => r.marketId === market.id).map((r) => [rowKey(r.marketId, r.side), r]));
    for (const [side, n] of next) afterRows.set(rowKey(market.id, side as PositionSide), { id: '', marketId: market.id, symbol: market.symbol, side: side as PositionSide, size: n.size, entryPrice: n.entry, margin: n.margin, leverage: n.leverage, markPrice: exec.mark, maxLeverage: market.maxLeverage });
    const portion = openingPortion(state, order, market.id, afterRows, opts.residual.remaining);
    const takerRate = resolveFeeRate({ marketType: market.marketType, liquidity: 'TAKER', schedule: state.settings.fees, makerOverride: market.makerFeeRate, takerOverride: market.takerFeeRate });
    reserved = reservationFor(portion, opts.residual.price, leverage, takerRate);
  }

  const lifecycle = opts.afterStatus === 'FILLED' ? 'FILLED' : order.lifecycle === 'PROTECTIVE_EXIT_PENDING' ? 'PROTECTIVE_EXIT_PENDING' : 'PARTIALLY_FILLED';
  const updated = await tx.order.update({
    where: { id: order.id },
    data: {
      filledSize: newFilled.toFixed(),
      avgFillPrice: avg.toDecimalPlaces(10).toFixed(),
      status: opts.afterStatus,
      lifecycle,
      pendingReason: null,
      reservedMargin: reserved.toFixed(),
      version: { increment: 1 },
      ...(opts.triggeredAt !== undefined ? { triggeredAt: opts.triggeredAt } : {}),
      ...(opts.cancelReason !== undefined ? { cancelReason: opts.cancelReason } : {}),
    },
  });

  // Committed account event (private stream, replay cursor)
  await recordAccountEvent(tx, order.accountId, 'FILL', {
    fillId: fill.id,
    orderId: order.id,
    symbol: market.symbol,
    side: order.side,
    price: dbPrice.toFixed(),
    size: exec.size.toFixed(),
    fee: fee.toFixed(),
    realizedPnl: realizedPnl.toFixed(),
    liquidity: exec.liquidity,
    classification: exec.classification ?? null,
    orderStatus: opts.afterStatus,
  });

  // A leg that was closed completely takes its exit orders with it; a leg that only shrank shrinks its protection
  if (cls.closeSide) {
    if (next.get(cls.closeSide)!.size.lte(0)) {
      await cancelReduceOnlyOrders(tx, order.accountId, market.id, cls.closeSide, order.id, 'POSITION_CLOSED');
    } else {
      await resizeProtection(tx, order.accountId, market.id, cls.closeSide, next.get(cls.closeSide)!.size, order.id);
    }
  }

  // The entry filled in full: arm the linked TP / SL bracket exactly once for the quantity that was actually opened
  if (opts.afterStatus === 'FILLED' && cls.openSide && cls.openSize.gt(0) && order.bracket) {
    await armBracket(tx, updated, market, cls.openSide, newFilled.gt(0) ? Decimal.min(newFilled, next.get(cls.openSide)!.size) : cls.openSize);
  }

  return { fill, order: updated };
}

// ------------------------- protection (TP / SL / OCO) -------------------------

interface StoredBracketLeg {
  type: ProtectiveChildType;
  trigger: string;
  limit: string | null;
}
interface StoredBracket {
  takeProfit?: StoredBracketLeg | null;
  stopLoss?: StoredBracketLeg | null;
  armed?: boolean;
}

// OCO group of the exits that protect one leg: an existing group is reused, otherwise a new one is created.
async function ocoGroupFor(tx: Tx, accountId: string, marketId: string, leg: PositionSide): Promise<string> {
  const existing = await tx.order.findFirst({
    where: { accountId, marketId, reduceOnly: true, type: { in: EXIT_TYPES }, status: { in: [...ACTIVE_STATUSES] }, ocoGroupId: { not: null }, side: leg === 'LONG' ? 'SELL' : 'BUY' },
    select: { ocoGroupId: true },
  });
  return existing?.ocoGroupId ?? randomUUID();
}

// Arms the stored bracket of a FILLED entry: one reduce-only TP and / or SL, linked by an OCO group, sized to the opened quantity.
// Idempotent: the deterministic clientOrderId makes a repeated call (restart, retry) create nothing twice.
async function armBracket(tx: Tx, parent: Order, market: Market, leg: PositionSide, qty: Decimal) {
  const bracket = parent.bracket as StoredBracket | null;
  if (!bracket || bracket.armed) return;
  const group = randomUUID();
  const closeSide: OrderSide = leg === 'LONG' ? 'SELL' : 'BUY';
  const make = async (kind: 'TAKE_PROFIT' | 'STOP_LOSS', l: StoredBracketLeg | null | undefined) => {
    if (!l) return;
    const clientOrderId = `bracket:${parent.id}:${kind}`;
    const exists = await tx.order.findUnique({ where: { accountId_clientOrderId: { accountId: parent.accountId, clientOrderId } }, select: { id: true } });
    if (exists) return;
    const child = await tx.order.create({
      data: {
        accountId: parent.accountId,
        marketId: market.id,
        clientOrderId,
        side: closeSide,
        type: kind,
        status: 'NEW',
        lifecycle: 'TRIGGER_ARMED',
        size: qty.toFixed(),
        triggerPrice: l.trigger,
        limitPrice: l.type === 'LIMIT' ? l.limit : null,
        exitExecution: l.type,
        leverage: parent.leverage,
        reduceOnly: true,
        positionSide: leg,
        timeInForce: 'GTC',
        parentOrderId: parent.id,
        ocoGroupId: group,
      },
    });
    await recordAccountEvent(tx, parent.accountId, 'PROTECTION_ARMED', { orderId: child.id, parentOrderId: parent.id, kind, exitExecution: l.type, trigger: l.trigger, limit: l.limit, size: qty.toFixed(), ocoGroupId: group });
  };
  await make('TAKE_PROFIT', bracket.takeProfit);
  await make('STOP_LOSS', bracket.stopLoss);
  await tx.order.update({ where: { id: parent.id }, data: { bracket: { ...bracket, armed: true } as unknown as Prisma.InputJsonObject } });
}

// Exit coverage never exceeds the live position (spec: PermittedExitQty). After a reduction every protective order that is
// larger than the remaining position is cut down to it. A "close the whole position" exit follows the position by itself.
async function resizeProtection(tx: Tx, accountId: string, marketId: string, leg: PositionSide, positionSize: Decimal, exceptId: string) {
  const exits = await tx.order.findMany({
    where: { accountId, marketId, reduceOnly: true, closePosition: false, type: { in: EXIT_TYPES }, status: { in: [...ACTIVE_STATUSES] }, side: leg === 'LONG' ? 'SELL' : 'BUY', id: { not: exceptId } },
  });
  for (const o of exits) {
    const remaining = toD(o.size).minus(toD(o.filledSize));
    if (remaining.lte(positionSize)) continue;
    await tx.order.update({ where: { id: o.id }, data: { size: toD(o.filledSize).plus(positionSize).toFixed(), version: { increment: 1 } } });
  }
}

// ----------------------------- cancellation ----------------------------

export async function cancelOrderRow(tx: Tx, orderId: string, reason: string) {
  const order = await tx.order.update({
    where: { id: orderId },
    data: { status: 'CANCELED', lifecycle: reason === 'EXPIRED' ? 'EXPIRED' : 'CANCELLED', reservedMargin: '0', cancelReason: reason, version: { increment: 1 } },
  });
  await recordAccountEvent(tx, order.accountId, reason === 'EXPIRED' ? 'ORDER_EXPIRED' : 'ORDER_CANCELLED', { orderId, reason });
  return order;
}

// Cancels working orders of an account. Without a filter it cancels everything (breach, pass, admin lock).
export async function cancelActiveOrders(
  tx: Tx,
  accountId: string,
  reason: string,
  filter: { marketId?: string; side?: OrderSide } = {},
) {
  const result = await tx.order.updateMany({
    where: { accountId, status: { in: [...ACTIVE_STATUSES] }, ...filter },
    data: { status: 'CANCELED', lifecycle: 'CANCELLED', reservedMargin: '0', cancelReason: reason },
  });
  if (result.count > 0) await recordAccountEvent(tx, accountId, 'ORDER_CANCELLED', { reason, count: result.count });
  return result.count;
}

// Reduce-only orders (TP, SL, reduce-only limits) that belong to one leg of one market.
async function cancelReduceOnlyOrders(tx: Tx, accountId: string, marketId: string, leg: PositionSide, exceptId: string, reason: string) {
  await tx.order.updateMany({
    where: {
      accountId,
      marketId,
      id: { not: exceptId },
      reduceOnly: true,
      side: leg === 'LONG' ? 'SELL' : 'BUY',
      status: { in: [...ACTIVE_STATUSES] },
    },
    data: { status: 'CANCELED', lifecycle: 'CANCELLED', reservedMargin: '0', cancelReason: reason },
  });
}

// ------------------------------ live quotes ----------------------------

export interface LiveQuote {
  book: BookSnapshot;
  // Verified Mark: triggers, PnL and risk. Never an ordinary fill price.
  mark: Decimal;
  // Oracle: hourly funding and the verified backstop reference
  oracle: Decimal;
  // When the mark was received
  markAt: number;
  // Always false since V5.1: a synthetic book can no longer be created
  synthetic: boolean;
}

// The data a fill is allowed to use (Risk V5.1 RE-11): Mark / Oracle not older than 5000 ms, BBO / L2 book not older than 2000 ms,
// coherent (positive prices, non negative sizes, sorted, not crossed). There is NO fallback to a stored or overridden price:
// the arguments force / override / storedMark are accepted for compatibility with older callers and are ignored.
export function liveQuote(symbol: string, force: boolean, override?: PriceInput, storedMark?: Decimal): LiveQuote {
  void force;
  void override;
  void storedMark;
  const book = priceFeed.getBook(symbol);
  const mark = priceFeed.getMark(symbol);

  if (!(priceFeed.isFresh(symbol) && book && mark)) {
    reject('MARKET_FEED_STALE', 'Price is outdated, trading is temporarily blocked', {
      feedStatus: priceFeed.feedStatus(symbol),
      bookFresh: priceFeed.isBookFresh(symbol),
      markFresh: priceFeed.isMarkFresh(symbol),
      markAgeMs: priceFeed.markAgeMs(symbol),
    });
  }
  if (!validateBookIntegrity(book!)) {
    reject('INVALID_MARKET_SNAPSHOT', 'The market snapshot is invalid (crossed or malformed order book), no fill is possible', { symbol });
  }
  return { book: book!, mark: mark!.mark, oracle: mark!.oracle, markAt: mark!.receivedAt, synthetic: false };
}

// B01: the quote of a decision is taken AFTER the account lock, but the fill is committed a little later. Right before the fill is
// written the quote must still be inside the freshness limits at that moment (book incl. its delivery delay <= 2 s, mark <= 5 s), and the
// feed itself must still be healthy. Commit time is never treated as decision time.
export function quoteStillValid(symbol: string, quote: LiveQuote, now = Date.now()): boolean {
  // TR-01: absolute source age (exchange time to commit time), never smaller than the receive age plus the delivery lag
  const { top: bookAge, depth: depthAge } = bookAgesOf(quote.book, now, currentFeedClock());
  return bookAge <= staleBookMs && depthAge <= staleBookMs && now - quote.markAt <= staleMarkMs && priceFeed.isFresh(symbol, now);
}

function revalidateAtCommit(symbol: string, quote: LiveQuote) {
  if (!quoteStillValid(symbol, quote)) {
    reject('MARKET_FEED_STALE', 'Price became outdated while the order was being processed, nothing was executed', { feedStatus: priceFeed.feedStatus(symbol) });
  }
}

// Stores the snapshot behind a decision once (unique checksum) and returns its id (Trading V5.2 section 15 market_snapshots).
export async function persistSnapshot(tx: Tx, symbol: string, quote: LiveQuote): Promise<string> {
  const top = (levels: BookLevel[]) => levels.slice(0, 50).map((l) => [l.price.toFixed(), l.size.toFixed()]);
  const bids = top(quote.book.bids);
  const asks = top(quote.book.asks);
  const checksum = sha256([symbol, quote.book.seq, quote.book.receivedAt, quote.markAt, quote.mark.toFixed(), JSON.stringify(bids), JSON.stringify(asks)].join('|'));
  const row = await tx.marketSnapshot.upsert({
    where: { checksum },
    create: {
      symbol,
      seq: quote.book.seq,
      observedAt: quote.book.exchangeTime ? new Date(quote.book.exchangeTime) : null,
      receivedAt: new Date(quote.book.receivedAt),
      mark: quote.mark.toFixed(),
      oracle: quote.oracle.toFixed(),
      bestBid: bestBid(quote.book)?.toFixed() ?? null,
      bestAsk: bestAsk(quote.book)?.toFixed() ?? null,
      bids,
      asks,
      checksum,
    },
    update: {},
    select: { id: true },
  });
  return row.id;
}

// One execution built from a validated L2 plan: the VWAP is the price of the fill.
function executionOf(quote: LiveQuote, plan: Pick<FullFillPlanOk, 'levels' | 'size' | 'notional' | 'vwap'> | (PartialFillPlan & { vwap: Decimal }), liquidity: LiquidityKind, extra: { snapshotId?: string | null; attemptId?: string | null; classification: string }): Execution {
  return {
    size: plan.size,
    notional: plan.notional,
    price: plan.vwap,
    liquidity,
    levels: plan.levels,
    bookTime: quote.book.exchangeTime ?? quote.book.receivedAt,
    mark: quote.mark,
    synthetic: false,
    snapshotId: extra.snapshotId ?? null,
    attemptId: extra.attemptId ?? null,
    classification: extra.classification,
  };
}

// Liquidity guard (spec section 5): a single opening entry may not exceed 10 percent of the 30 second robust median
// visible relevant-side depth within 1 percent of the mark. Returns null while no depth sample exists yet.
export function liquidityLimitUsd(symbol: string, side: OrderSide): Decimal | null {
  const depth = priceFeed.robustDepthUsd(symbol, side);
  return depth ? maxNotionalByLiquidity(depth) : null;
}

function assertLiquidity(symbol: string, side: OrderSide, notional: Decimal) {
  const cap = liquidityLimitUsd(symbol, side);
  if (!cap) reject('LIQUIDITY_UNAVAILABLE', 'Order book depth is not available yet, try again in a moment');
  if (notional.gt(cap!)) {
    reject('LIQUIDITY_GUARD', `This order is larger than the visible liquidity allows (maximum ${cap!.toFixed(2)} USD)`, {
      maxNotionalUsd: cap!.toFixed(2),
    });
  }
}

// Rejects a failed ALL-OR-NONE plan with the stable reason.
function rejectPlan(plan: Extract<ReturnType<typeof planFullFill>, { ok: false }>, symbol: string): never {
  if (plan.failure === 'INVALID_MARKET_SNAPSHOT') return reject('INVALID_MARKET_SNAPSHOT', 'The market snapshot is invalid, no fill is possible', { symbol });
  return reject('PRICE_PROTECTION_EXCEEDED', 'The full order cannot be filled inside the 0.5 percent price protection of the current Mid. Nothing was executed.', {
    eligibleSize: plan.eligibleSize.toFixed(),
    offendingPrice: plan.offendingPrice?.toFixed() ?? null,
    mid: plan.mid?.toFixed() ?? null,
  });
}

// Actionable opening capacity of the ticket (V5.2 section 3): the smallest of margin + fee, gross exposure room, symbol cap and
// the 10 percent depth cap, floored to the lot step. A non-active account always has zero actionable capacity.
export function computeCapacity(args: {
  state: EngineState;
  market: Market;
  quote: LiveQuote;
  side: OrderSide;
  leverage: number;
  feeRate: Decimal;
  referencePrice: Decimal;
  accountActive: boolean;
}) {
  const legs = legsFromRows(args.state.rows, args.market.symbol, args.quote.mark);
  const before = computeMetrics(args.state.balance, legs, args.state.working, { liabilities: args.state.liabilities, holds: args.state.holds });
  const symbolBefore = symbolSideNotional(legs, args.state.working, args.market.symbol, openingSideOf(args.side));
  const symbolRoom = args.market.maxNotionalUsd ? Decimal.max(0, toD(args.market.maxNotionalUsd).minus(symbolBefore)) : null;
  const exposureRoom = Decimal.max(0, before.equity.mul(args.state.grossMultiple).minus(before.grossWithOrders));
  const marksVerified = args.state.rows.every((r) => priceFeed.isMarkFresh(r.symbol));
  const capacity = maxOpeningNotional({
    freeMargin: before.availableMargin,
    leverage: args.leverage,
    feeRate: args.feeRate,
    exposureRoom,
    symbolRoom,
    depthCap: liquidityLimitUsd(args.market.symbol, args.side),
    accountActionable: args.accountActive && marksVerified,
  });
  return { ...capacity, maxQty: maxQtyOf(capacity.maxNotional, args.referencePrice, args.market.sizeStep), before, exposureRoom, symbolRoom };
}

// ----------------------------- submit order ----------------------------

const ENTRY_TRIGGER_TYPES: OrderType[] = ['STOP_MARKET', 'STOP_LIMIT'];

export async function submitOrder(tx: Tx, params: OrderParams): Promise<OrderResult> {
  await lockAccount(tx, params.accountId);

  // Duplicate protection comes FIRST (before the account status check): a retry of a committed order must return that order
  // even when the order itself caused the account to be locked. Same clientOrderId = same result, never a second execution.
  if (params.clientOrderId) {
    const existing = await tx.order.findUnique({
      where: { accountId_clientOrderId: { accountId: params.accountId, clientOrderId: params.clientOrderId } },
    });
    if (existing) {
      const fills = await tx.fill.findMany({ where: { orderId: existing.id }, orderBy: { createdAt: 'asc' } });
      return { order: existing, fills, duplicate: true };
    }
  }

  const force = !!params.force;
  const account = await tx.tradingAccount.findUniqueOrThrow({ where: { id: params.accountId }, include: { plan: true } });
  const rules = rulesOf(account);
  const type = params.type;
  const exit = type === 'TAKE_PROFIT' || type === 'STOP_LOSS';
  const reduceOnly = exit ? true : params.reduceOnly;

  // RK-02 / RK-03: new exposure is blocked while recovery is not complete (trading readiness) and while this account waits for the
  // closing-hour funding of a daily reset (RESET_PENDING hold). Cancellation and risk-reducing orders stay available.
  if (!reduceOnly && !force) {
    if (!isTradingReady()) reject('TRADING_NOT_READY', 'Trading is temporarily unavailable while the system recovers', { readiness: readinessSnapshot().state });
    // RK-03: authoritative check at the transaction boundary. The durable READY record (generation, owner lease, expiry) must prove readiness
    // right now; the cached flag alone is not enough. An account with unresolved funding is restricted on its own.
    const durable = await durableReadinessVerdict(tx);
    if (!durable.ok) reject('TRADING_NOT_READY', 'Trading is temporarily unavailable while the system recovers', { readiness: durable.reason });
    const accountGate = await accountRecoveryGate(tx, params.accountId);
    if (accountGate) reject('ACCOUNT_RECOVERY_PENDING', 'New positions are blocked until the funding of this account is fully resolved', { reason: accountGate });
    if (account.resetHoldSince) reject('ACCOUNT_RESET_PENDING', 'New positions are blocked until the daily reset of this account is complete', { reason: account.resetHoldReason });
  }

  // Account stage permissions (Risk V5.1 RE-22). Only an ACTIVE account trades. A PASS_CANDIDATE account may still reduce
  // (positions are being resolved). A failed / closing account has zero capacity: the forced close workflow owns its positions.
  if (account.status !== 'ACTIVE' && !force) {
    const allowedReduction = account.status === 'PASS_CANDIDATE' && reduceOnly;
    if (!allowedReduction) {
      const breached = account.status === 'BREACHED' || account.status === 'DISABLED' || account.status === 'CLOSURE_PENDING';
      reject('ACCOUNT_NOT_ACTIVE', 'This account cannot trade', { status: account.status, ...(breached ? { stableCode: 'ACCOUNT_BREACHED' } : {}) });
    }
  }
  if (params.expectedAccountVersion != null && params.expectedAccountVersion !== account.eventSeq) {
    reject('ACCOUNT_VERSION_CHANGED', 'The account changed since your last view. Refresh and review the order again.', { expected: params.expectedAccountVersion, current: account.eventSeq });
  }

  const market = await tx.market.findUnique({ where: { symbol: params.symbol.toUpperCase() } });
  if (!market || !market.isEnabled) reject('MARKET_DISABLED', 'Market is not available');
  const mkt = market!;
  if (mkt.isHalted && !force) reject('MARKET_DISABLED', 'Market is halted');

  const settings = await getSetting('trading');
  const kill = await getSetting('killSwitches');

  // ---- modify: the order that will be replaced ----
  const ignore = new Set<string>();
  let replaced: Order | null = null;
  if (params.replaceOrderId) {
    replaced = await tx.order.findFirst({ where: { id: params.replaceOrderId, accountId: params.accountId } });
    if (!replaced) throw ApiError.notFound('Order not found');
    if (replaced.status === 'FILLED') reject('ORDER_ALREADY_FILLED', 'Order is already filled');
    if (!ACTIVE_STATUSES.includes(replaced.status as 'NEW')) reject('ORDER_NOT_ACTIVE', 'Order is no longer active');
    ignore.add(replaced.id);
  }

  // ---- order shape ----
  if (type === 'MARKET' && (params.limitPrice || params.triggerPrice)) reject('INVALID_ORDER', 'A market order has no price');
  if (type === 'LIMIT' && !params.limitPrice) reject('INVALID_ORDER', 'A limit order needs a limit price');
  if (type === 'LIMIT' && params.triggerPrice) reject('INVALID_ORDER', 'A limit order has no trigger price');
  if (type !== 'LIMIT' && params.postOnly) reject('INVALID_ORDER', 'Post-only is only available for limit orders');
  if (params.timeInForce === 'IOC') reject('INVALID_ORDER', 'IOC orders are not enabled in this version');
  if (params.expiresAt && type !== 'LIMIT') reject('INVALID_ORDER', 'Expiry is only available for limit orders');
  if (type === 'STOP_MARKET' && (reduceOnly || params.limitPrice)) reject('INVALID_ORDER', reduceOnly ? 'Use a stop-loss order to close a position' : 'A stop market order has no limit price');
  if (type === 'STOP_LIMIT' && (!params.triggerPrice || !params.limitPrice)) reject('INVALID_ORDER', 'A stop limit order needs a trigger price and a limit price');
  if (type === 'STOP_LIMIT' && reduceOnly) reject('INVALID_ORDER', 'Use a stop-loss order with a limit child to close a position');
  if ((type === 'STOP_MARKET' || exit) && !params.triggerPrice) reject('INVALID_ORDER', 'A trigger price is required');
  if (params.closePosition && !exit && !reduceOnly) reject('INVALID_ORDER', 'closePosition requires a reduce-only order');
  // TP / SL child family: MARKET has no limit price, LIMIT needs its own (minimum SELL / maximum BUY) price
  const exitExecution: ProtectiveChildType | null = exit ? (params.exitExecution ?? (params.limitPrice ? 'LIMIT' : 'MARKET')) : null;
  if (exit && exitExecution === 'MARKET' && params.limitPrice) reject('INVALID_TP_SL', 'A market take-profit / stop-loss has no limit price');
  if (exit && exitExecution === 'LIMIT' && !params.limitPrice) reject('INVALID_TP_SL', 'A limit take-profit / stop-loss needs a limit price');
  if (!exit && params.exitExecution) reject('INVALID_ORDER', 'exitExecution is only for take-profit / stop-loss orders');

  // ---- feed, quote and position legs ----
  const marketRows = await tx.position.findMany({ where: { accountId: params.accountId, marketId: mkt.id } });
  const legRow = (leg: PositionSide) => marketRows.find((r) => r.side === leg && toD(r.size).gt(0));
  const legState = (leg: PositionSide) => {
    const r = legRow(leg);
    return r ? { side: leg, size: toD(r.size) } : null;
  };

  // One-way mode (V1): a reduce-only / exit order always works on the leg its side closes. A leftover hedge pair (older accounts)
  // can only be reduced, never grown.
  const legacyHedge = !!legRow('LONG') && !!legRow('SHORT');
  let positionSide: PositionSide | null = null;
  if (reduceOnly || exit) {
    const leg = closingLegOf(params.side);
    if (params.positionSide && params.positionSide !== leg) reject('INVALID_POSITION_SIDE', 'This order side does not reduce that position');
    positionSide = leg;
  }

  const quote = liveQuote(mkt.symbol, force);
  const q: Quote = { bid: bestBid(quote.book), ask: bestAsk(quote.book), mark: quote.mark };

  // ---- size ----
  let size: Decimal;
  const heldLeg = positionSide ? legRow(positionSide) : undefined;
  if (params.closePosition) {
    if (!heldLeg) reject('NO_POSITION', 'There is no open position to close');
    size = toD(heldLeg!.size);
  } else {
    if (!params.size) reject('INVALID_LOT', 'Order size is required');
    size = params.size!;
    if (!force && checkSize(size, { sizeStep: mkt.sizeStep, minSize: mkt.minSize }) !== 'OK') {
      reject('INVALID_LOT', `Size must be a multiple of ${mkt.sizeStep.toString()} (minimum ${mkt.minSize.toString()})`);
    }
  }

  if ((reduceOnly || exit) && !force) {
    if (!heldLeg) reject('NO_POSITION', 'There is no open position to reduce');
    // PermittedExitQty: a reduce-only / exit order never reverses or enlarges a position, its size is capped to the open quantity
    if (!params.closePosition && size.gt(toD(heldLeg!.size))) size = toD(heldLeg!.size);
  }

  const cls = classifyOrder('ONE_WAY', params.side, positionSide, legState('LONG'), legState('SHORT'), size);
  if (cls.exceedsLeg) reject('REDUCE_ONLY_EXCESS', 'Order is larger than the position it would reduce');
  if (reduceOnly && cls.openSize.gt(0)) reject('REDUCE_ONLY', 'Reduce-only order would not reduce a position');
  const opens = cls.openSize.gt(0) || ENTRY_TRIGGER_TYPES.includes(type);
  if (opens && legacyHedge && !force) reject('HEDGE_NOT_AVAILABLE', 'Hedge mode is not available. Reduce the old long / short pair of this market to one net position first.');

  // New exposure pauses while the book and the mark disagree too much (spec: 0.75 % BTC / ETH / SOL, 1.5 % others)
  if (opens && !force && isDivergenceExceeded(mkt.symbol, priceFeed.divergencePct(mkt.symbol))) {
    reject('MARKET_PRICE_DIVERGENCE', `New ${mkt.symbol} positions are paused because the order book and the mark price disagree`, {
      divergencePct: priceFeed.divergencePct(mkt.symbol)?.toFixed(4),
    });
  }
  // A partial close may not leave a dust position below the minimum order value
  if (!force && !params.closePosition && type === 'MARKET' && reduceOnly && heldLeg) {
    const residual = toD(heldLeg.size).minus(size);
    if (residualTooSmall(residual, quote.mark, mkt.minNotionalUsd)) {
      reject('RESIDUAL_BELOW_MIN', `This partial close would leave less than ${mkt.minNotionalUsd.toString()} USD open. Close the whole position instead.`, {
        residualSize: residual.toFixed(),
      });
    }
  }

  // ---- leverage, caps, switches ----
  const leverageCap = Math.min(mkt.maxLeverage, rules.maxLeverage);
  if (opens && !force) {
    if (!Number.isInteger(params.leverage) || params.leverage < 1 || params.leverage > leverageCap) {
      reject('LEVERAGE_CAP', `Leverage must be between 1 and ${leverageCap} for ${mkt.symbol}`, { max: leverageCap });
    }
    if (kill.pauseTrading) reject('TRADING_PAUSED', 'Trading is paused by the platform');
    if (mkt.isCloseOnly) reject('MARKET_CLOSE_ONLY', `${mkt.symbol} only accepts orders that reduce a position`);
  }
  const leverage = opens ? params.leverage : (heldLeg?.leverage ?? params.leverage);

  // ---- prices ----
  const pricePrecisionRules = { pricePrecision: mkt.pricePrecision, priceTick: mkt.priceTick };
  if (params.limitPrice && !checkPrice(params.limitPrice, pricePrecisionRules)) {
    reject('INVALID_TICK', `Price must be a multiple of ${mkt.priceTick.toString()} (max 5 significant figures)`);
  }
  if (params.triggerPrice && !checkPrice(params.triggerPrice, pricePrecisionRules)) {
    reject('INVALID_TICK', `Trigger price must be a multiple of ${mkt.priceTick.toString()} (max 5 significant figures)`);
  }

  const refPrice = params.limitPrice ?? params.triggerPrice ?? quote.mark;
  if (opens && !force && size.mul(refPrice).lt(toD(mkt.minNotionalUsd))) {
    reject('BELOW_MIN_NOTIONAL', `Minimum order value for ${mkt.symbol} is ${mkt.minNotionalUsd.toString()} USD`, { minimum: mkt.minNotionalUsd.toString() });
  }

  // ---- trigger orders: correct side, not already triggered (verified Mark) ----
  if (params.triggerPrice && !force) {
    if (isTriggered(type as TriggerOrderType, params.side, params.triggerPrice, q)) {
      reject('TRIGGER_WOULD_FIRE', 'The trigger price is already reached. Choose a price on the other side of the market.');
    }
  }

  // ---- ticket capacity confirmed by the trader (V5.2: never silently resize a confirmed order) ----
  if (opens && !force && params.expectedMaxQty && cls.openSize.gt(0)) {
    const feeProbe = resolveFeeRate({ marketType: mkt.marketType, liquidity: 'TAKER', schedule: settings.fees, makerOverride: mkt.makerFeeRate, takerOverride: mkt.takerFeeRate });
    const state0 = await loadState(tx, params.accountId, ignore);
    const cap = computeCapacity({ state: state0, market: mkt, quote, side: params.side, leverage, feeRate: feeProbe, referencePrice: refPrice, accountActive: account.status === 'ACTIVE' });
    if (cls.openSize.gt(params.expectedMaxQty)) {
      reject('ORDER_CAPACITY_EXCEEDED', 'The order is larger than the maximum you confirmed. It was not resized.', { confirmedMaxQty: params.expectedMaxQty.toFixed(), currentMaxQty: cap.maxQty.toFixed() });
    }
    if (cls.openSize.gt(cap.maxQty)) {
      reject('CAPACITY_CHANGED', 'The available capacity changed since the preview. Review the new maximum and confirm again.', { currentMaxQty: cap.maxQty.toFixed(), binding: cap.binding });
    }
  }

  // ---- order count limits ----
  if (!force && (type === 'LIMIT' || ENTRY_TRIGGER_TYPES.includes(type)) && !reduceOnly) {
    const openOrders = await tx.order.count({
      where: { accountId: params.accountId, status: { in: [...ACTIVE_STATUSES] }, reduceOnly: false, type: { in: ['LIMIT', 'STOP_MARKET', 'STOP_LIMIT'] }, id: { notIn: [...ignore] } },
    });
    if (openOrders >= settings.maxOpenOrders) reject('OPEN_ORDER_LIMIT', `At most ${settings.maxOpenOrders} open orders are allowed`);
  }
  // Exposure-increasing requests per account (reduce-only exits are exempt): 5 per second and 120 per minute
  if (opens && !force) {
    const now = Date.now();
    const [lastSecond, lastMinute] = await Promise.all([
      tx.order.count({ where: { accountId: params.accountId, reduceOnly: false, createdAt: { gte: new Date(now - 1_000) } } }),
      tx.order.count({ where: { accountId: params.accountId, reduceOnly: false, createdAt: { gte: new Date(now - 60_000) } } }),
    ]);
    if (lastSecond >= ORDER_RATE_PER_SECOND || lastMinute >= ORDER_RATE_PER_MINUTE) {
      throw new ApiError(429, 'ORDER_RATE_LIMIT', `Too many new-exposure orders (maximum ${ORDER_RATE_PER_SECOND} per second and ${ORDER_RATE_PER_MINUTE} per minute)`);
    }
  }
  if (exit && !force) {
    const legOrders = await tx.order.findMany({
      where: { accountId: params.accountId, marketId: mkt.id, positionSide, type: { in: EXIT_TYPES }, status: { in: [...ACTIVE_STATUSES] }, id: { notIn: [...ignore] } },
    });
    if (legOrders.length >= settings.maxExitLegsPerPosition) {
      reject('EXIT_LEG_LIMIT', `At most ${settings.maxExitLegsPerPosition} take-profit / stop-loss orders per position`);
    }
    const sameKind = legOrders.filter((o) => o.type === type);
    if (params.closePosition || sameKind.some((o) => o.closePosition)) {
      if (sameKind.length > 0) reject('EXIT_SIZE_EXCEEDS_POSITION', 'A full-position exit cannot be combined with other exits of the same kind');
    }
    const committed = sameKind.reduce((s, o) => s.plus(toD(o.size).minus(toD(o.filledSize))), ZERO);
    if (committed.plus(size).gt(toD(heldLeg!.size))) {
      reject('EXIT_SIZE_EXCEEDS_POSITION', 'Take-profit / stop-loss sizes together exceed the position size');
    }
  }
  if (opens && !force && cls.openSide && !(legRow(cls.openSide))) {
    const legs = await tx.position.count({ where: { accountId: params.accountId, size: { gt: 0 } } });
    if (legs >= settings.maxPositionLegs) reject('OPEN_POSITION_LIMIT', `At most ${settings.maxPositionLegs} open positions are allowed`);
  }

  // ---- attached TP / SL bracket: validated together with the entry, stored INACTIVE ----
  let storedBracket: StoredBracket | null = null;
  if (params.bracket && (params.bracket.takeProfit || params.bracket.stopLoss)) {
    if (reduceOnly || exit || cls.closeSize.gt(0) || cls.openSize.lte(0) && !ENTRY_TRIGGER_TYPES.includes(type)) {
      reject('INVALID_TP_SL', 'A TP / SL bracket can only be attached to an order that opens a position');
    }
    const leg = openingSideOf(params.side);
    const issues: string[] = [];
    const store = (kind: 'TAKE_PROFIT' | 'STOP_LOSS', l?: BracketLegParams | null): StoredBracketLeg | null => {
      if (!l) return null;
      const found = validateBracketLeg(kind, leg, l, refPrice).filter((i) => !(params.acknowledgeAtypicalBracket && (i === 'TP_DIRECTION_INVALID' || i === 'SL_DIRECTION_INVALID')));
      issues.push(...found.map((i) => `${kind}:${i}`));
      if (!checkPrice(l.trigger, pricePrecisionRules)) issues.push(`${kind}:INVALID_TICK`);
      if (l.limit && !checkPrice(l.limit, pricePrecisionRules)) issues.push(`${kind}:INVALID_TICK`);
      return { type: l.type, trigger: l.trigger.toFixed(), limit: l.type === 'LIMIT' && l.limit ? l.limit.toFixed() : null };
    };
    storedBracket = { takeProfit: store('TAKE_PROFIT', params.bracket.takeProfit), stopLoss: store('STOP_LOSS', params.bracket.stopLoss), armed: false };
    // The whole entry + bracket is refused: no silent unprotected entry from a bracket the trader asked for
    if (issues.length > 0) reject('INVALID_TP_SL', 'The take-profit / stop-loss setup is invalid. Correct it or confirm the atypical setup.', { issues });
  }

  // ---- limit orders: marketability against the verified BOOK at acceptance, and post-only ----
  const marketable = type === 'LIMIT' ? isBookMarketable(params.side, params.limitPrice!, q) : false;
  if (type === 'LIMIT' && params.postOnly && marketable) {
    reject('POST_ONLY_WOULD_TAKE', 'A post-only order would execute immediately. Choose a price that rests in the book.');
  }

  // ---- execution plan of an order that fills now (validated before anything is written) ----
  //   Market (manual, incl. manual close): the FULL size on L2 levels inside the 0.5 percent Mid bound, or rejected
  //   Marketable Limit: the FULL size at the limit or better, taker; without full depth it stays pending (no partial fill)
  //   Forced / risk Market: partial L2 slices (no manual guard), see executeForcedSlice for the durable workflow
  let planned: Execution | null = null;
  let pendingReason: string | null = null;
  let snapshotId: string | null = null;
  if (type === 'MARKET' && !force) {
    const plan = planFullFill(quote.book, params.side, size, { manualGuard: true });
    if (!plan.ok) rejectPlan(plan, mkt.symbol);
    const okPlan = plan as FullFillPlanOk;
    if (cls.openSize.gt(0)) assertLiquidity(mkt.symbol, params.side, cls.openSize.mul(okPlan.vwap));
    snapshotId = await persistSnapshot(tx, mkt.symbol, quote);
    planned = executionOf(quote, okPlan, 'TAKER', { snapshotId, classification: 'MARKET_TAKER' });
  } else if (type === 'MARKET' && force) {
    const part = planPartialFill(quote.book, params.side, size);
    if (part.size.lte(0) || !part.vwap) reject('FORCED_CLOSE_NO_DEPTH', 'The verified book has no depth for this close right now');
    snapshotId = await persistSnapshot(tx, mkt.symbol, quote);
    planned = executionOf(quote, { ...part, vwap: part.vwap! }, 'TAKER', { snapshotId, classification: 'FORCED_SLICE' });
  } else if (type === 'LIMIT' && marketable) {
    const plan = planFullFill(quote.book, params.side, size, { limitPrice: params.limitPrice });
    if (plan.ok) {
      if (cls.openSize.gt(0) && !force) assertLiquidity(mkt.symbol, params.side, cls.openSize.mul(plan.vwap));
      snapshotId = await persistSnapshot(tx, mkt.symbol, quote);
      planned = executionOf(quote, plan, 'TAKER', { snapshotId, classification: 'MARKETABLE_LIMIT_TAKER' });
    } else if (plan.failure === 'INVALID_MARKET_SNAPSHOT') {
      rejectPlan(plan, mkt.symbol);
    } else {
      // Marketable but the full eligible depth is not there: PENDING, no fee, no fill, reservation retained
      pendingReason = 'LIMIT_FULL_DEPTH_UNAVAILABLE';
    }
  }
  if (type === 'LIMIT' && !planned) snapshotId = snapshotId ?? (await persistSnapshot(tx, mkt.symbol, quote));

  // ----------------------------- create the order -----------------------------
  const order = await tx.order.create({
    data: {
      accountId: params.accountId,
      marketId: mkt.id,
      clientOrderId: params.clientOrderId,
      side: params.side,
      type,
      status: 'NEW',
      lifecycle: planned ? 'EXECUTING' : type === 'LIMIT' ? 'RESTING' : 'TRIGGER_ARMED',
      size: size.toFixed(),
      limitPrice: params.limitPrice?.toFixed(),
      triggerPrice: params.triggerPrice?.toFixed(),
      closePosition: !!params.closePosition,
      leverage,
      reduceOnly,
      positionSide,
      timeInForce: 'GTC',
      postOnly: !!params.postOnly,
      exitExecution,
      bracket: storedBracket ? (storedBracket as unknown as Prisma.InputJsonObject) : undefined,
      pendingReason,
      acceptedMarketable: type === 'LIMIT' ? marketable : undefined,
      quoteSnapshotId: snapshotId,
      // Resting limit orders expire at this time (null = good till cancelled)
      expiresAt: type === 'LIMIT' && !planned ? (params.expiresAt ?? null) : null,
      // TP / SL of one position share an OCO group (TP and SL of the same leg cancel / resize each other)
      ocoGroupId: exit && positionSide ? await ocoGroupFor(tx, params.accountId, mkt.id, positionSide) : undefined,
    },
  });
  await recordAccountEvent(tx, params.accountId, 'ORDER_ACCEPTED', { orderId: order.id, symbol: mkt.symbol, side: params.side, type, size: size.toFixed(), pendingReason, lifecycle: order.lifecycle });

  const fills: OrderResult['fills'] = [];
  let current = order;
  const settleOpts = { enforce: !force, ignoreOrderIds: ignore };

  if (planned) {
    if (!force) revalidateAtCommit(mkt.symbol, quote);
    const partial = type === 'MARKET' && force && planned.size.lt(size);
    const result = await settle(tx, order, mkt, planned, { ...settleOpts, afterStatus: partial ? 'PARTIALLY_FILLED' : 'FILLED', residual: null });
    fills.push(result.fill);
    current = result.order;
  } else if (type === 'LIMIT') {
    // Not (fully) executable now: the order rests until a later fresh book proves the FULL quantity at its price
    current = await restOrder(tx, order, mkt, ignore, force, quote.mark);
  } else if (type === 'STOP_LIMIT') {
    // The trigger child is only created by the Mark trigger. Until then it reserves nothing (it is revalidated and reserved then).
    current = order;
  }
  // STOP_MARKET, TAKE_PROFIT and STOP_LOSS stay armed (NEW) until the matcher triggers them.

  // Modify: the replacement is accepted, the old order goes away in the same transaction
  if (replaced) {
    await tx.order.update({
      where: { id: replaced.id },
      data: { status: 'CANCELED', lifecycle: 'CANCELLED', reservedMargin: '0', cancelReason: `REPLACED_BY:${order.id}`, version: { increment: 1 } },
    });
    await recordAccountEvent(tx, params.accountId, 'ORDER_CANCELLED', { orderId: replaced.id, reason: `REPLACED_BY:${order.id}` });
  }

  return { order: current, fills, duplicate: false };
}

// Places a limit order into the book: checks the margin / exposure it would need and reserves it.
async function restOrder(tx: Tx, order: Order, market: Market, ignore: ReadonlySet<string>, force: boolean, mark: Decimal): Promise<Order> {
  if (order.reduceOnly) return order; // exits reserve nothing
  const state = await loadState(tx, order.accountId, new Set([order.id, ...ignore]));
  const rows = new Map(state.rows.map((r) => [rowKey(r.marketId, r.side), r]));
  const remaining = toD(order.size).minus(toD(order.filledSize));
  const portion = openingPortion(state, order, market.id, rows, remaining);
  if (portion.lte(0)) return order;

  const price = toD(order.limitPrice!);
  const takerRate = resolveFeeRate({ marketType: market.marketType, liquidity: 'TAKER', schedule: state.settings.fees, makerOverride: market.makerFeeRate, takerOverride: market.takerFeeRate });
  const reserved = reservationFor(portion, price, order.leverage, takerRate);
  const exposure: WorkingExposure = { marketKey: market.symbol, side: openingSideOf(order.side), remaining: portion, price, reserved };

  if (!force) {
    await assertNoCrossAccountHedge(tx, { userId: state.userId, accountId: order.accountId, marketId: market.id, symbol: market.symbol, openSide: openingSideOf(order.side) });
    enforceExposure({
      state,
      market,
      thisMark: mark,
      balanceAfter: state.balance,
      rowsAfter: state.rows,
      workingBefore: state.working,
      workingAfter: [...state.working, exposure],
      openSide: openingSideOf(order.side),
      // No fee is booked while the order only rests; the check runs when it fills
      checkBreach: false,
    });
  }
  const updated = await tx.order.update({ where: { id: order.id }, data: { reservedMargin: reserved.toFixed() } });
  if (order.pendingReason) await recordAccountEvent(tx, order.accountId, 'ORDER_PENDING', { orderId: order.id, reason: order.pendingReason });
  return updated;
}

// ------------------------- working orders (matcher) --------------------

export interface WorkingOutcome {
  // Size that was filled in this call
  filled: Decimal;
}

export interface WorkingContext {
  // Kept for older callers. Since V5.1 no price is derived from an outage mark: a fill always needs fresh verified L2 depth.
  afterGap: boolean;
  // Shared depth of the current snapshot (TE-26): competing virtual orders of one sweep never claim the same simulated depth
  allocator?: DepthAllocator;
}

// Stores the reason an order waits, once per change (no event spam).
async function markPending(tx: Tx, order: Order, reason: string) {
  if (order.pendingReason === reason) return;
  await tx.order.update({ where: { id: order.id }, data: { pendingReason: reason, version: { increment: 1 } } });
  await recordAccountEvent(tx, order.accountId, 'ORDER_PENDING', { orderId: order.id, reason });
}

// Evaluates ONE working order against the live verified market (called by the order matcher inside a transaction):
//  * resting / marketable limit : fills in FULL (all-or-none) when the verified L2 book shows the whole remaining quantity at the
//                                 limit or better. Maker only when it was genuinely resting at acceptance, otherwise taker.
//                                 No full depth = stays PENDING (no fee, no partial fill, reservation retained).
//  * stop market entry          : the Mark triggers it, then it is an ordinary Market order (full-or-reject, 0.5 percent guard).
//  * stop limit entry           : the Mark activates exactly one price-limited all-or-none child (never converted to Market).
//  * TP / SL, Market child      : the Mark triggers, reduce-only L2 slices (partial allowed), retried 0 / 500 / 1000 ms, then
//                                 once per second up to 30 s, then PROTECTIVE_EXIT_PENDING (once per 5 s, never abandoned).
//  * TP / SL, Limit child       : the Mark triggers a price-limited reduce-only child: all-or-none or pending, never Market.
//  * OCO                        : an SL trigger cancels the sibling TP at once, a TP keeps the SL armed (resized by the position).
//  * expiry                     : a resting limit order past its expiry is cancelled and its reservation released once.
export async function processWorkingOrder(tx: Tx, orderId: string, ctx: WorkingContext): Promise<WorkingOutcome> {
  const none: WorkingOutcome = { filled: ZERO };
  const peek = await tx.order.findUnique({ where: { id: orderId }, select: { accountId: true } });
  if (!peek) return none;
  await lockAccount(tx, peek.accountId);

  // Re-read after the lock: another transaction may have changed the order
  const order = await tx.order.findUnique({ where: { id: orderId } });
  if (!order || !ACTIVE_STATUSES.includes(order.status as 'NEW')) return none;

  const account = await tx.tradingAccount.findUniqueOrThrow({ where: { id: order.accountId }, select: { status: true, resetHoldSince: true } });
  // Hard breach / closure outranks every ordinary protective or pending order (the forced close workflow owns the positions)
  if (account.status !== 'ACTIVE' && !(account.status === 'PASS_CANDIDATE' && order.reduceOnly)) {
    await cancelOrderRow(tx, order.id, 'ACCOUNT_INACTIVE');
    return none;
  }

  // Expiry does not depend on prices
  if (order.expiresAt && order.expiresAt.getTime() <= Date.now()) {
    await cancelOrderRow(tx, order.id, 'EXPIRED');
    return none;
  }

  const market = await tx.market.findUniqueOrThrow({ where: { id: order.marketId } });
  const opening = !order.reduceOnly;
  if (!market.isEnabled) {
    await cancelOrderRow(tx, order.id, 'MARKET_DISABLED');
    return none;
  }
  if (market.isHalted) return none; // armed orders wait, no fills while halted
  if (opening && market.isCloseOnly) {
    await cancelOrderRow(tx, order.id, 'MARKET_CLOSE_ONLY');
    return none;
  }
  if (opening && (await getSetting('killSwitches')).pauseTrading) return none;
  // RK-02 / RK-03: an armed opening order waits (no fill) while recovery or the account reset hold is open; protective exits are not blocked
  if (opening && (!isTradingReady() || account.resetHoldSince)) return none;
  // RK-03: the durable READY record and the account level funding gate are checked at the transaction boundary as well
  if (opening && (!(await durableReadinessVerdict(tx)).ok || (await accountRecoveryGate(tx, order.accountId)))) return none;

  // No fills and no triggers on stale or invalid data (Mark / Oracle <= 5 s, BBO / L2 <= 2 s)
  const rawBook = priceFeed.getBook(market.symbol);
  const mark = priceFeed.getMark(market.symbol);
  if (!rawBook || !mark || !priceFeed.isFresh(market.symbol) || !validateBookIntegrity(rawBook)) return none;
  // New entries wait while the book and the mark disagree too much (exits stay possible)
  if (opening && isDivergenceExceeded(market.symbol, priceFeed.divergencePct(market.symbol))) return none;
  const quote: LiveQuote = { book: rawBook, mark: mark.mark, oracle: mark.oracle, markAt: mark.receivedAt, synthetic: false };
  const q: Quote = { bid: bestBid(rawBook), ask: bestAsk(rawBook), mark: mark.mark };
  // Depth that earlier orders of this sweep already claimed is not available again
  const book = ctx.allocator ? ctx.allocator.remainingBook(rawBook) : rawBook;

  const remaining = toD(order.size).minus(toD(order.filledSize));
  if (remaining.lte(0) && !order.closePosition) {
    await tx.order.update({ where: { id: order.id }, data: { status: 'FILLED', lifecycle: 'FILLED', reservedMargin: '0' } });
    return none;
  }

  const rejectOrder = async (err: unknown, final: 'REJECTED' | 'CANCELED') => {
    if (!(err instanceof ApiError)) throw err;
    await tx.order.update({
      where: { id: order.id },
      data: {
        status: final,
        lifecycle: final === 'REJECTED' ? 'REJECTED' : 'CANCELLED',
        reservedMargin: '0',
        version: { increment: 1 },
        ...(final === 'REJECTED' ? { rejectReason: err.code } : { cancelReason: err.code }),
      },
    });
    await recordAccountEvent(tx, order.accountId, final === 'REJECTED' ? 'ORDER_REJECTED' : 'ORDER_CANCELLED', { orderId: order.id, reason: err.code, stableCode: stableCodeOf(err.code) ?? null });
    return none;
  };

  // The leg that a reduce-only order works on
  const legSide = order.reduceOnly ? closingLegOf(order.side) : null;
  const leg = legSide
    ? await tx.position.findUnique({ where: { accountId_marketId_side: { accountId: order.accountId, marketId: market.id, side: legSide } } })
    : null;
  const legSize = leg ? toD(leg.size) : ZERO;

  if (order.reduceOnly && legSize.lte(0)) {
    await cancelOrderRow(tx, order.id, 'POSITION_CLOSED');
    return none;
  }

  const isTriggerType = order.type === 'STOP_MARKET' || order.type === 'STOP_LIMIT' || order.type === 'TAKE_PROFIT' || order.type === 'STOP_LOSS';
  const exitLimitChild = isExit(order.type) && order.exitExecution === 'LIMIT';
  let current = order;

  // ---------------------------- Mark trigger ----------------------------
  let justTriggered = false;
  if (isTriggerType && !order.triggeredAt) {
    if (!isTriggered(order.type as TriggerOrderType, order.side, toD(order.triggerPrice!), q)) return none;
    justTriggered = true;
    const limitFamily = order.type === 'STOP_LIMIT' || exitLimitChild;
    current = await tx.order.update({
      where: { id: order.id },
      data: {
        triggeredAt: new Date(),
        triggerSeq: rawBook.seq,
        triggeredMark: mark.mark.toFixed(),
        lifecycle: limitFamily ? 'TRIGGERED_LIMIT_PENDING' : 'EXECUTING',
        // Passivity of a limit child is judged at the trigger event: a child that does not cross the book yet is genuinely resting
        acceptedMarketable: limitFamily ? isBookMarketable(order.side, toD(order.limitPrice!), q) : undefined,
        quoteSnapshotId: await persistSnapshot(tx, market.symbol, quote),
        version: { increment: 1 },
      },
    });
    await recordAccountEvent(tx, order.accountId, 'ORDER_TRIGGERED', { orderId: order.id, type: order.type, triggerPrice: order.triggerPrice?.toString() ?? null, mark: mark.mark.toFixed(), exitExecution: order.exitExecution });
    // OCO: a triggered stop loss atomically cancels the conflicting take-profit (even a pending TP limit child)
    if (order.type === 'STOP_LOSS' && order.ocoGroupId) {
      await tx.order.updateMany({
        where: { ocoGroupId: order.ocoGroupId, id: { not: order.id }, type: 'TAKE_PROFIT', status: { in: [...ACTIVE_STATUSES] } },
        data: { status: 'CANCELED', lifecycle: 'CANCELLED', reservedMargin: '0', cancelReason: 'OCO_SL_TRIGGERED' },
      });
    }
  }

  const step = toD(market.sizeStep);

  // ---------------------- protective MARKET child (TP / SL) ----------------------
  if (isExit(order.type) && !exitLimitChild) {
    const now = Date.now();
    const schedule = protectiveSchedule({ triggeredAtMs: (current.triggeredAt ?? new Date()).getTime(), attempts: current.retryCount, lastAttemptAtMs: current.lastAttemptAt?.getTime() ?? null, nowMs: now });
    if (!schedule.due) return none;

    // PermittedExitQty: never more than the live position, a full-position exit follows the position
    const want = order.closePosition ? legSize : Decimal.min(remaining, legSize);
    if (want.lte(0)) {
      await cancelOrderRow(tx, order.id, 'POSITION_CLOSED');
      return none;
    }
    const part = planPartialFill(book, order.side, want);
    const attemptNo = current.retryCount + 1;

    if (part.size.lte(0) || !part.vwap) {
      // No verified depth right now: keep the triggered intent, retry on the schedule, alert operations after 30 s
      const data: Prisma.OrderUpdateInput = { retryCount: attemptNo, lastAttemptAt: new Date(now), nextAttemptAt: new Date(schedule.nextAttemptAtMs), version: { increment: 1 } };
      if (schedule.pending) data.lifecycle = 'PROTECTIVE_EXIT_PENDING';
      if (schedule.pending && !current.pendingAlertedAt) {
        data.pendingAlertedAt = new Date(now);
        data.pendingReason = 'PROTECTIVE_EXIT_PENDING';
        await tx.riskEvent.create({ data: { accountId: order.accountId, type: 'PROTECTIVE_EXIT_PENDING', details: { orderId: order.id, symbol: market.symbol, residualQty: want.toFixed(), attempts: attemptNo, triggeredAt: current.triggeredAt?.toISOString() ?? null } } });
        await recordAccountEvent(tx, order.accountId, 'PROTECTIVE_EXIT_PENDING', { orderId: order.id, residualQty: want.toFixed(), attempts: attemptNo });
      }
      await tx.order.update({ where: { id: order.id }, data });
      return none;
    }

    const snapshotId = await persistSnapshot(tx, market.symbol, quote);
    const exec = executionOf(quote, { ...part, vwap: part.vwap! }, 'TAKER', { snapshotId, attemptId: `${order.id}:a${attemptNo}`, classification: 'PROTECTIVE_MARKET_SLICE' });
    const done = part.size.gte(want) && (order.closePosition || part.size.gte(remaining) || part.size.gte(legSize));
    // Stale at commit: no fill, the retry schedule continues with the next fresh book
    if (!quoteStillValid(market.symbol, quote)) return none;
    try {
      const result = await settle(tx, current, market, exec, { enforce: false, afterStatus: done ? 'FILLED' : 'PARTIALLY_FILLED', residual: null, triggeredAt: justTriggered ? current.triggeredAt : undefined });
      await tx.order.update({ where: { id: order.id }, data: { retryCount: attemptNo, lastAttemptAt: new Date(now), nextAttemptAt: new Date(now + 500) } });
      ctx.allocator?.claim(order.side, part.levels);
      return { filled: toD(result.fill.size) };
    } catch (err) {
      return rejectOrder(err, 'CANCELED');
    }
  }

  // ------------------------ stop MARKET entry (ordinary Market after the trigger) ------------------------
  if (order.type === 'STOP_MARKET') {
    let want = remaining;
    if (step.gt(0)) want = floorToStep(want, step);
    if (want.lte(0)) return none;
    const plan = planFullFill(book, order.side, want, { manualGuard: true });
    if (!plan.ok) {
      // Full-or-reject: the failure reason is recorded, there is no guaranteed trigger-price fill
      return rejectOrder(ApiError.unprocessable(plan.failure === 'INVALID_MARKET_SNAPSHOT' ? 'INVALID_MARKET_SNAPSHOT' : 'PRICE_PROTECTION_EXCEEDED', 'The triggered stop could not be executed in full inside the price protection'), 'REJECTED');
    }
    try {
      assertLiquidity(market.symbol, order.side, want.mul(plan.vwap));
      if (!quoteStillValid(market.symbol, quote)) return none;
      const snapshotId = await persistSnapshot(tx, market.symbol, quote);
      const result = await settle(tx, current, market, executionOf(quote, plan, 'TAKER', { snapshotId, classification: 'STOP_MARKET_TAKER' }), { enforce: true, afterStatus: 'FILLED', residual: null, triggeredAt: current.triggeredAt });
      ctx.allocator?.claim(order.side, plan.levels);
      return { filled: toD(result.fill.size) };
    } catch (err) {
      return rejectOrder(err, 'REJECTED');
    }
  }

  // --------- limit family: resting / marketable LIMIT, triggered STOP_LIMIT, triggered TP / SL limit child ---------
  const limit = toD(current.limitPrice!);

  // A stop limit that just fired becomes a working limit order: it needs its margin reservation now (revalidated at trigger)
  if (justTriggered && order.type === 'STOP_LIMIT') {
    try {
      current = await restOrder(tx, current, market, new Set(), false, mark.mark);
    } catch (err) {
      return rejectOrder(err, 'REJECTED');
    }
  }

  // A genuinely resting order must see at least one LATER coherent book update before it can fill (no fill from the acceptance snapshot)
  const referenceAt = (current.triggeredAt ?? current.createdAt).getTime();
  if (current.acceptedMarketable === false && rawBook.receivedAt <= referenceAt) return none;

  let want = order.reduceOnly ? (order.closePosition ? legSize : Decimal.min(remaining, legSize)) : remaining;
  if (step.gt(0)) want = floorToStep(want, step);
  if (want.lte(0)) return none;

  const plan = planFullFill(book, order.side, want, { limitPrice: limit });
  if (!plan.ok) {
    // No full price-qualified depth: stays PENDING (zero fee, reservation kept). An invalid snapshot is simply not tradable.
    if (plan.failure !== 'INVALID_MARKET_SNAPSHOT') await markPending(tx, current, 'LIMIT_FULL_DEPTH_UNAVAILABLE');
    return none;
  }

  try {
    // The 10 percent depth cap is checked again at the moment of the fill; the order keeps waiting when it fails
    if (opening) {
      const cap = liquidityLimitUsd(market.symbol, order.side);
      if (!cap || want.mul(plan.vwap).gt(cap)) {
        await markPending(tx, current, 'ENTRY_LIQUIDITY_10PCT');
        return none;
      }
    }
    // Maker only when the order was genuinely passive at acceptance and later full depth is proven; otherwise taker
    const liquidity: LiquidityKind = current.acceptedMarketable === false ? 'MAKER' : 'TAKER';
    if (!quoteStillValid(market.symbol, quote)) return none;
    const snapshotId = await persistSnapshot(tx, market.symbol, quote);
    const classification = liquidity === 'MAKER' ? 'RESTING_FULL_DEPTH_PROVEN' : current.acceptedMarketable ? 'MARKETABLE_AT_ACCEPTANCE' : 'LIMIT_TAKER';
    const result = await settle(tx, current, market, executionOf(quote, plan, liquidity, { snapshotId, classification }), { enforce: true, afterStatus: 'FILLED', residual: null, triggeredAt: current.triggeredAt });
    ctx.allocator?.claim(order.side, plan.levels);
    return { filled: toD(result.fill.size) };
  } catch (err) {
    return rejectOrder(err, 'CANCELED');
  }
}

// ----------------------- forced close slices and backstop -----------------------

export interface ForcedLegRef {
  accountId: string;
  symbol: string;
  // Closing side of the position (SELL for a long, BUY for a short)
  side: OrderSide;
  // Original quantity of the forced close of this leg
  originalQty: Decimal;
  batchId: string;
  leverage: number;
}

// The reduce-only order that carries the committed slices of one leg of a forced batch (created once, idempotent by clientOrderId).
async function forcedOrderFor(tx: Tx, ref: ForcedLegRef, market: Market): Promise<Order> {
  const clientOrderId = `forced:${ref.batchId}:${market.id}`;
  const existing = await tx.order.findUnique({ where: { accountId_clientOrderId: { accountId: ref.accountId, clientOrderId } } });
  if (existing) return existing;
  return tx.order.create({
    data: {
      accountId: ref.accountId,
      marketId: market.id,
      clientOrderId,
      side: ref.side,
      type: 'MARKET',
      status: 'PARTIALLY_FILLED',
      lifecycle: 'FORCED_CLOSE_IN_PROGRESS',
      size: ref.originalQty.toFixed(),
      leverage: ref.leverage,
      reduceOnly: true,
      positionSide: closingLegOf(ref.side),
      timeInForce: 'GTC',
    },
  });
}

// One depth attempt of a forced close (Risk-authorized, Trading-executed): takes what the fresh verified L2 book offers, up to the
// still open quantity, with the ordinary taker fee. Returns the committed quantity (0 when no fresh verified depth exists).
// Idempotent per (batch, leg, attempt): a restart that repeats the attempt cannot close or charge twice.
export async function executeForcedSlice(tx: Tx, ref: ForcedLegRef & { attemptNo: number; openQty: Decimal }): Promise<{ filled: Decimal; orderId: string; attempted: boolean }> {
  const market = await tx.market.findUniqueOrThrow({ where: { symbol: ref.symbol } });
  const order = await forcedOrderFor(tx, ref, market);
  const attemptId = `forced:${ref.batchId}:${market.id}:a${ref.attemptNo}`;
  if (await tx.fill.findUnique({ where: { attemptId }, select: { id: true } })) return { filled: ZERO, orderId: order.id, attempted: true };

  const book = priceFeed.getBook(ref.symbol);
  const mark = priceFeed.getMark(ref.symbol);
  // Without a fresh verified book this is NOT one of the three depth attempts (the caller does not count it)
  if (!book || !mark || !priceFeed.isFresh(ref.symbol) || !validateBookIntegrity(book)) return { filled: ZERO, orderId: order.id, attempted: false };
  const quote: LiveQuote = { book, mark: mark.mark, oracle: mark.oracle, markAt: mark.receivedAt, synthetic: false };

  const part = planPartialFill(book, ref.side, ref.openQty);
  if (part.size.lte(0) || !part.vwap) return { filled: ZERO, orderId: order.id, attempted: true };
  const snapshotId = await persistSnapshot(tx, ref.symbol, quote);
  const exec = executionOf(quote, { ...part, vwap: part.vwap! }, 'TAKER', { snapshotId, attemptId, classification: 'FORCED_DEPTH_SLICE' });
  const done = part.size.gte(ref.openQty);
  const result = await settle(tx, order, market, exec, { enforce: false, afterStatus: done && toD(order.filledSize).plus(part.size).gte(ref.originalQty) ? 'FILLED' : 'PARTIALLY_FILLED', residual: null });
  return { filled: toD(result.fill.size), orderId: order.id, attempted: true };
}

// Settles the residual of a forced close at a VERIFIED reference price (backstop). It is labelled a reference settlement, not an
// L2 fill: the levels hold one synthetic entry at the reference price, the fee is the ordinary taker fee on the residual notional.
export async function executeBackstop(tx: Tx, ref: ForcedLegRef & { qty: Decimal; price: Decimal; source: 'MARK' | 'ORACLE' }): Promise<{ filled: Decimal; orderId: string }> {
  const market = await tx.market.findUniqueOrThrow({ where: { symbol: ref.symbol } });
  const order = await forcedOrderFor(tx, ref, market);
  const attemptId = `forced:${ref.batchId}:${market.id}:backstop`;
  if (await tx.fill.findUnique({ where: { attemptId }, select: { id: true } })) return { filled: ZERO, orderId: order.id };

  const exec: Execution = {
    size: ref.qty,
    notional: ref.qty.mul(ref.price),
    price: ref.price,
    liquidity: 'TAKER',
    levels: [{ price: ref.price, size: ref.qty }],
    bookTime: null,
    mark: ref.price,
    synthetic: true,
    snapshotId: null,
    attemptId,
    classification: `BACKSTOP_REFERENCE_${ref.source}`,
  };
  const result = await settle(tx, order, market, exec, { enforce: false, afterStatus: 'FILLED', residual: null });
  return { filled: toD(result.fill.size), orderId: order.id };
}