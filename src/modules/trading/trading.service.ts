import type { OrderSide, PositionMode, PositionSide } from '@prisma/client';
import { logger } from '../../config/logger';
import { prisma, type Tx } from '../../config/prisma';
import { ApiError } from '../../utils/api-error';
import { Decimal, toD } from '../../utils/decimal';
import { recordHedgeAttempt } from '../risk/abuse.service';
import { getBreachReview, requestBreachReview } from '../risk/breach-review.service';
import { evaluateAccount, getPerformanceReport, getRiskStatus, listRiskEvents } from '../risk/risk.service';
import { computeAccountSnapshot, presentAccountOverview } from './account-snapshot';
import { listAccountEventsSince, recordAccountEvent } from './account-events';
import { ACTIVE_STATUSES, cancelOrderRow, lockAccount, submitOrder, type OrderParams, type PriceInput } from './order-engine';
import { previewOrder, type PreviewInput } from './order-preview';
import { assertOrderSafety } from './order-safety';
import { buildTradeHistory } from './trade-history';
import { tradingEvents } from './trading-events';

// =====================================================================
// Public trading API used by the routes (and by the risk engine).
// The matching logic itself lives in order-engine.ts.
// =====================================================================
///pakistan

export type { OrderParams, PriceInput } from './order-engine';

// Older name used by the risk engine: one market order inside an existing transaction.
export interface MarketOrderParams {
  accountId: string;
  symbol: string;
  side: OrderSide;
  size: Decimal;
  leverage: number;
  reduceOnly: boolean;
  clientOrderId?: string;
  // Used by the risk engine to close positions: skips margin / leverage checks and accepts a
  // fallback price when the feed is stale.
  force?: boolean;
  priceOverride?: PriceInput;
}

export function executeMarketOrder(tx: Tx, params: MarketOrderParams) {
  return submitOrder(tx, { ...params, type: 'MARKET' });
}

async function assertOwner(userId: string, accountId: string) {
  const account = await prisma.tradingAccount.findUnique({ where: { id: accountId } });
  if (!account || account.userId !== userId) throw ApiError.notFound('Account not found');
  return account;
}

// Extra protection of the public order endpoint (see order-safety.ts)
export interface PlaceOrderOptions {
  // Refuse an identical new order that arrives again within the duplicate window (admin setting risk.duplicateOrderWindowMs)
  guardDuplicates?: boolean;
}

// Runs one order in a transaction, then re-checks the risk rules.
async function runOrder(userId: string, params: OrderParams, options: PlaceOrderOptions = {}) {
  await assertOwner(userId, params.accountId);
  let result: Awaited<ReturnType<typeof submitOrder>>;
  try {
    // The safety check runs first, under the same account lock as the engine (idempotency key reuse, duplicate burst)
    result = await prisma.$transaction(
      async (tx) => {
        await assertOrderSafety(tx, params, { guardDuplicates: !!options.guardDuplicates });
        return submitOrder(tx, params);
      },
      { timeout: 10_000, maxWait: 5_000 },
    );
  } catch (err) {
    // A blocked hedge between the trader's own accounts is kept as a flag for staff review (written outside the rolled back transaction)
    if (err instanceof ApiError && err.code === 'CROSS_ACCOUNT_HEDGE') {
      const d = (err.details ?? {}) as { symbol?: string; openSide?: string; otherAccountId?: string };
      await recordHedgeAttempt({ userId, accountId: params.accountId, otherAccountId: d.otherAccountId ?? '', symbol: d.symbol ?? params.symbol, openSide: d.openSide ?? '' }).catch((e) =>
        logger.error({ err: e, accountId: params.accountId }, 'Could not record the hedge attempt'),
      );
    }
    throw err;
  }
  // Tell the terminal sessions of this account that orders / fills / positions changed (after the commit)
  if (!result.duplicate) tradingEvents.accountChanged(params.accountId, result.fills.length > 0 ? 'fill' : 'order');
  // Re-check risk rules right after a trade
  if (!result.duplicate && result.fills.length > 0) {
    await evaluateAccount(params.accountId).catch((err) => logger.error({ err, accountId: params.accountId }, 'Risk check after order failed'));
  }
  return { ...result, fill: result.fills[0] ?? null };
}

// Public entry point used by the trading routes.
export function placeOrder(userId: string, input: Omit<OrderParams, 'force' | 'priceOverride' | 'replaceOrderId'>, options: PlaceOrderOptions = {}) {
  return runOrder(userId, input, options);
}

// Modify = place the replacement (fully validated) and cancel the old order in one transaction.
// "size" is the quantity that should still be worked after the change.
export async function modifyOrder(
  userId: string,
  accountId: string,
  orderId: string,
  changes: { size?: Decimal; limitPrice?: Decimal; triggerPrice?: Decimal },
) {
  await assertOwner(userId, accountId);
  const old = await prisma.order.findFirst({ where: { id: orderId, accountId }, include: { market: { select: { symbol: true } } } });
  if (!old) throw ApiError.notFound('Order not found');
  if (old.type === 'MARKET') throw ApiError.unprocessable('INVALID_ORDER', 'A market order cannot be modified');
  if (old.status === 'FILLED') throw ApiError.unprocessable('ORDER_ALREADY_FILLED', 'Order is already filled');
  if (!ACTIVE_STATUSES.includes(old.status as 'NEW')) throw ApiError.unprocessable('ORDER_NOT_ACTIVE', 'Order is no longer active');

  const remaining = toD(old.size).minus(toD(old.filledSize));
  return runOrder(userId, {
    accountId,
    symbol: old.market.symbol,
    side: old.side,
    type: old.type,
    size: old.closePosition ? null : (changes.size ?? remaining),
    closePosition: old.closePosition,
    limitPrice: changes.limitPrice ?? (old.limitPrice ? toD(old.limitPrice) : null),
    triggerPrice: changes.triggerPrice ?? (old.triggerPrice ? toD(old.triggerPrice) : null),
    leverage: old.leverage,
    reduceOnly: old.reduceOnly,
    postOnly: old.postOnly,
    timeInForce: old.timeInForce,
    // The replacement keeps the expiry of the order it replaces
    expiresAt: old.expiresAt,
    positionSide: old.positionSide,
    replaceOrderId: old.id,
    // A replaced TP / SL keeps its child family (MARKET / LIMIT)
    exitExecution: old.exitExecution === 'LIMIT' || old.exitExecution === 'MARKET' ? old.exitExecution : undefined,
  });
}

// Cancel is idempotent: cancelling a cancelled order returns it, a filled order is reported.
export async function cancelOrder(userId: string, accountId: string, orderId: string) {
  await assertOwner(userId, accountId);
  const result = await prisma.$transaction(async (tx) => {
    await lockAccount(tx, accountId);
    const order = await tx.order.findFirst({ where: { id: orderId, accountId } });
    if (!order) throw ApiError.notFound('Order not found');
    if (order.status === 'FILLED') throw ApiError.unprocessable('ORDER_ALREADY_FILLED', 'Order is already filled');
    if (order.status === 'CANCELED' || order.status === 'REJECTED') return order;
    return cancelOrderRow(tx, order.id, 'USER');
  });
  tradingEvents.accountChanged(accountId, 'cancel');
  return result;
}

// Cancels every working order (entries AND exits), optionally for one symbol / side.
// Position closing and advanced jobs are separate actions.
export async function cancelAllOrders(userId: string, accountId: string, filter: { symbol?: string; side?: OrderSide } = {}) {
  await assertOwner(userId, accountId);
  const outcome = await prisma.$transaction(async (tx) => {
    await lockAccount(tx, accountId);
    const market = filter.symbol ? await tx.market.findUnique({ where: { symbol: filter.symbol.toUpperCase() } }) : null;
    if (filter.symbol && !market) throw ApiError.notFound('Market not found');
    const result = await tx.order.updateMany({
      where: {
        accountId,
        status: { in: [...ACTIVE_STATUSES] },
        ...(market ? { marketId: market.id } : {}),
        ...(filter.side ? { side: filter.side } : {}),
      },
      data: { status: 'CANCELED', lifecycle: 'CANCELLED', reservedMargin: '0', cancelReason: 'USER_CANCEL_ALL' },
    });
    if (result.count > 0) await recordAccountEvent(tx, accountId, 'ORDER_CANCELLED', { reason: 'USER_CANCEL_ALL', count: result.count });
    return { canceled: result.count };
  });
  if (outcome.canceled > 0) tradingEvents.accountChanged(accountId, 'cancel');
  return outcome;
}

// Closes a position (or part of it) with a reduce-only market order at the fresh server mark price (taker fee).
// A partial close that would leave less than the minimum order value is rejected (close the whole position instead).
export async function closePosition(
  userId: string,
  accountId: string,
  symbol: string,
  options: { size?: Decimal; positionSide?: PositionSide; clientOrderId?: string } = {},
) {
  // A retried close returns the first result, even when that close already removed the position
  if (options.clientOrderId) {
    await assertOwner(userId, accountId);
    const existing = await prisma.order.findUnique({ where: { accountId_clientOrderId: { accountId, clientOrderId: options.clientOrderId } } });
    if (existing) {
      const fills = await prisma.fill.findMany({ where: { orderId: existing.id }, orderBy: { createdAt: 'asc' } });
      return { order: existing, fills, duplicate: true, fill: fills[0] ?? null };
    }
  }
  const rows = await prisma.position.findMany({
    where: { accountId, market: { symbol: symbol.toUpperCase() }, size: { gt: 0 }, ...(options.positionSide ? { side: options.positionSide } : {}) },
  });
  if (rows.length === 0) throw ApiError.notFound('No open position in this market');
  if (rows.length > 1) throw ApiError.unprocessable('POSITION_SIDE_REQUIRED', 'Hedge mode: choose LONG or SHORT to close');
  const position = rows[0];

  const total = toD(position.size);
  const size = options.size ?? total;
  return placeOrder(userId, {
    accountId,
    symbol,
    side: position.side === 'LONG' ? 'SELL' : 'BUY',
    type: 'MARKET',
    size: size.gte(total) && !options.size ? total : size,
    leverage: position.leverage,
    reduceOnly: true,
    positionSide: position.side,
    // A retried close (double click, timeout) returns the first result instead of closing twice
    clientOrderId: options.clientOrderId,
  });
}

// Closes every open position (or only longs / only shorts). Each market is its own transaction:
// a thin book on one market never blocks the others, and nothing is reported as closed unless it was.
export async function closeAllPositions(userId: string, accountId: string, only?: PositionSide) {
  await assertOwner(userId, accountId);
  const rows = await prisma.position.findMany({
    where: { accountId, size: { gt: 0 }, ...(only ? { side: only } : {}) },
    include: { market: { select: { symbol: true } } },
  });

  const results: Array<{ symbol: string; side: PositionSide; closed: string; remaining: string; error?: { code: string; message: string } }> = [];
  for (const row of rows) {
    try {
      const r = await closePosition(userId, accountId, row.market.symbol, { positionSide: row.side });
      const filled = r.fills.reduce((s, f) => s.plus(toD(f.size)), new Decimal(0));
      results.push({ symbol: row.market.symbol, side: row.side, closed: filled.toFixed(), remaining: toD(row.size).minus(filled).toFixed() });
    } catch (err) {
      if (!(err instanceof ApiError)) throw err;
      results.push({ symbol: row.market.symbol, side: row.side, closed: '0', remaining: toD(row.size).toFixed(), error: { code: err.code, message: err.message } });
    }
  }
  return { results };
}

// Position mode. Spec v1: ONE net position per symbol, there is no hedge mode for traders.
// Setting ONE_WAY is accepted (it is the only mode), HEDGE is refused.
export async function setPositionMode(userId: string, accountId: string, mode: PositionMode) {
  await assertOwner(userId, accountId);
  if (mode === 'HEDGE') throw ApiError.unprocessable('HEDGE_NOT_AVAILABLE', 'Hedge mode is not available. Every symbol has one net position.');
  return prisma.$transaction(async (tx) => {
    await lockAccount(tx, accountId);
    const [positions, orders] = await Promise.all([
      tx.position.count({ where: { accountId, size: { gt: 0 } } }),
      tx.order.count({ where: { accountId, status: { in: [...ACTIVE_STATUSES] } } }),
    ]);
    if (positions > 0 || orders > 0) {
      throw ApiError.unprocessable('POSITION_MODE_LOCKED', 'Close all positions and cancel all orders before changing the position mode');
    }
    const account = await tx.tradingAccount.update({ where: { id: accountId }, data: { positionMode: mode }, select: { positionMode: true } });
    return { positionMode: account.positionMode };
  });
}

// ----------------------------- Queries --------------------------------

export async function listMyAccounts(userId: string) {
  return prisma.tradingAccount.findMany({
    where: { userId },
    include: { plan: { select: { name: true } } },
    orderBy: { createdAt: 'desc' },
  });
}

// Live risk and performance view: floors, room, profit target progress, exposure, margin and trading results.
export async function getAccountRisk(userId: string, accountId: string) {
  await assertOwner(userId, accountId);
  return getRiskStatus(accountId);
}

// Trading performance: win rate, profit factor, expectancy, streaks, daily net result and realized drawdown.
export async function getAccountPerformance(userId: string, accountId: string) {
  await assertOwner(userId, accountId);
  return getPerformanceReport(accountId);
}

// Paginated risk and breach history of the account (newest first).
export async function getAccountRiskEvents(userId: string, accountId: string, opts: { limit: number; before?: Date }) {
  await assertOwner(userId, accountId);
  return listRiskEvents(accountId, opts);
}

// Technical breach review: request within 72 hours of a breach, and read its state.
export const requestAccountBreachReview = (userId: string, accountId: string, reason: string) => requestBreachReview(userId, accountId, reason);
export const getAccountBreachReview = (userId: string, accountId: string) => getBreachReview(userId, accountId);

export async function getAccountOverview(userId: string, accountId: string) {
  const account = await assertOwner(userId, accountId);
  const snapshot = await prisma.$transaction((tx) => computeAccountSnapshot(tx, accountId));
  return presentAccountOverview(account, snapshot);
}

// Committed account events after a cursor (private stream replay over HTTP).
export async function listAccountEvents(userId: string, accountId: string, afterSeq: number, limit = 200) {
  await assertOwner(userId, accountId);
  const events = await prisma.$transaction((tx) => listAccountEventsSince(tx, accountId, afterSeq, limit));
  return { events: events.map((e) => ({ seq: e.seq, type: e.type, payload: e.payload, createdAt: e.createdAt })), lastSeq: events.length ? events[events.length - 1].seq : afterSeq };
}

// Trade preview for the order ticket: read only, nothing is reserved or written.
export async function previewTrade(userId: string, input: PreviewInput) {
  await assertOwner(userId, input.accountId);
  return prisma.$transaction((tx) => previewOrder(tx, input));
}

export async function listOrders(userId: string, accountId: string, opts: { limit?: number; active?: boolean } = {}) {
  await assertOwner(userId, accountId);
  return prisma.order.findMany({
    where: { accountId, ...(opts.active ? { status: { in: [...ACTIVE_STATUSES] } } : {}) },
    include: { market: { select: { symbol: true } } },
    orderBy: { createdAt: 'desc' },
    take: opts.limit ?? 50,
  });
}

export async function getOrder(userId: string, accountId: string, orderId: string) {
  await assertOwner(userId, accountId);
  const order = await prisma.order.findFirst({
    where: { id: orderId, accountId },
    include: { market: { select: { symbol: true } }, fills: { orderBy: { createdAt: 'asc' } } },
  });
  if (!order) throw ApiError.notFound('Order not found');
  return order;
}

export async function listFills(userId: string, accountId: string, limit = 50) {
  await assertOwner(userId, accountId);
  return prisma.fill.findMany({
    where: { accountId },
    include: { market: { select: { symbol: true } } },
    orderBy: { createdAt: 'desc' },
    take: limit,
  });
}

export async function listLedger(userId: string, accountId: string, limit = 100) {
  await assertOwner(userId, accountId);
  return prisma.ledgerEntry.findMany({ where: { accountId }, orderBy: { createdAt: 'desc' }, take: limit });
}

// Funding charged or credited to the account, newest first (hourly rows). Amount: negative = paid, positive = received.
export async function listFundingPayments(userId: string, accountId: string, limit = 100) {
  await assertOwner(userId, accountId);
  const rows = await prisma.fundingPayment.findMany({
    where: { accountId, appliedAt: { not: null } },
    include: { market: { select: { symbol: true } } },
    orderBy: { hourStart: 'desc' },
    take: limit,
  });
  return {
    payments: rows.map((r) => ({
      id: r.id,
      symbol: r.market.symbol,
      side: r.side,
      size: r.size.toString(),
      rate: r.rate?.toString() ?? null,
      amount: r.amount?.toString() ?? null,
      time: r.hourStart.toISOString(),
    })),
  };
}
// Closed trades with their real open time, duration, entry + exit fees and funding (rebuilt from every fill,
// see trade-history.ts), the ledger balance per UTC day and the totals that reconcile them.
// shortcut: replays the account's whole history on each call; fine for prop accounts, page it if one grows past ~50k fills.
export async function getTradeHistory(userId: string, accountId: string) {
  const account = await assertOwner(userId, accountId);
  const [fills, funding, ledger] = await Promise.all([
    prisma.fill.findMany({ where: { accountId }, include: { market: { select: { symbol: true } } }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] }),
    prisma.fundingPayment.findMany({ where: { accountId, appliedAt: { not: null }, amount: { not: null } }, include: { market: { select: { symbol: true } } } }),
    prisma.ledgerEntry.findMany({ where: { accountId }, orderBy: { createdAt: 'asc' }, select: { type: true, amount: true, balanceAfter: true, createdAt: true } }),
  ]);
  const history = buildTradeHistory(
    fills.map((f) => ({ id: f.id, symbol: f.market.symbol, side: f.side, price: toD(f.price), size: toD(f.size), fee: toD(f.fee), realizedPnl: toD(f.realizedPnl), at: f.createdAt })),
    funding.map((f) => ({ symbol: f.market.symbol, amount: toD(f.amount!), at: f.hourStart })),
  );

  // Ledger balance at the end of each UTC day (the last point is the current booked balance)
  const byDay = new Map<string, { time: string; balance: string }>();
  for (const e of ledger) byDay.set(e.createdAt.toISOString().slice(0, 10), { time: e.createdAt.toISOString(), balance: e.balanceAfter.toString() });

  const sum = (rows: { amount: unknown }[]) => rows.reduce<Decimal>((s, r) => s.plus(toD(r.amount as never)), new Decimal(0));
  const gross = fills.reduce((s, f) => s.plus(toD(f.realizedPnl)), new Decimal(0));
  const fees = fills.reduce((s, f) => s.plus(toD(f.fee)), new Decimal(0));
  const fundingNet = sum(ledger.filter((e) => e.type === 'FUNDING'));
  const ledgerResult = toD(account.balance).minus(toD(account.startingBalance));
  const tradingNet = gross.minus(fees);

  return {
    accountId,
    asOf: new Date().toISOString(),
    trades: history.trades.map((t) => ({
      id: t.id,
      symbol: t.symbol,
      side: t.side,
      size: t.size.toString(),
      entryPrice: t.entryPrice.toString(),
      exitPrice: t.exitPrice.toString(),
      openedAt: t.openedAt?.toISOString() ?? null,
      closedAt: t.closedAt.toISOString(),
      durationSec: t.openedAt ? Math.round((t.closedAt.getTime() - t.openedAt.getTime()) / 1000) : null,
      gross: t.gross.toString(),
      fees: t.entryFee.plus(t.exitFee).toString(),
      funding: t.funding.toString(),
      net: t.net.toString(),
    })),
    balanceSeries: [...byDay.entries()].map(([date, p]) => ({ date, ...p })),
    totals: {
      startingBalance: toD(account.startingBalance).toString(),
      balance: toD(account.balance).toString(),
      grossRealizedPnl: gross.toString(),
      fees: fees.toString(),
      // Net trading result: realized PnL minus every trading fee (funding excluded)
      netTradingResult: tradingNet.toString(),
      funding: fundingNet.toString(),
      // Balance change since the start (trading + funding + payouts / adjustments)
      ledgerResult: ledgerResult.toString(),
      otherAdjustments: ledgerResult.minus(tradingNet).minus(fundingNet).toString(),
      // Entry fees / funding of positions still open: not part of a closed trade yet
      openPositionFees: history.openFees.toString(),
      openPositionFunding: history.openFunding.toString(),
    },
  };
}

// Trader bell (GET /trading/notifications): the trader's own events, newest first, built from the records that already
// exist (account activations, risk events, payouts). Nothing is stored for it; the client keeps its read state.
const RISK_NOTICES: Record<string, { title: string; body: string }> = {
  DAILY_LOSS_BREACH: { title: 'Daily loss limit reached', body: 'The account was breached by the daily loss rule.' },
  MAX_DRAWDOWN_BREACH: { title: 'Max loss limit reached', body: 'The account was breached by the max drawdown rule.' },
  FORCED_CLOSE: { title: 'Positions closed', body: 'Open positions were closed after a breach.' },
  LIQUIDATION: { title: 'Liquidation', body: 'A position was liquidated.' },
  PROFIT_TARGET_REACHED: { title: 'Profit target reached', body: 'The challenge objective is met.' },
  MANUAL_LOCK: { title: 'Account locked', body: 'The risk team locked the account.' },
  PROTECTIVE_EXIT_PENDING: { title: 'TP / SL close pending', body: 'A triggered TP / SL could not close the whole position yet.' },
};
const PAYOUT_NOTICES: Record<string, string> = {
  REQUESTED: 'Payout requested',
  APPROVED: 'Payout approved',
  REJECTED: 'Payout rejected',
  SENT: 'Payout sent',
  CONFIRMED: 'Payout confirmed on-chain',
  FAILED: 'Payout failed',
};

export async function listMyNotifications(userId: string, limit = 30) {
  const accounts = await prisma.tradingAccount.findMany({ where: { userId }, include: { plan: { select: { name: true } } }, orderBy: { createdAt: 'desc' } });
  const ids = accounts.map((a) => a.id);
  const name = (id: string) => `Account #PE-${id.slice(-4).toUpperCase()}`;
  const [events, payouts] = await Promise.all([
    prisma.riskEvent.findMany({ where: { accountId: { in: ids }, type: { in: Object.keys(RISK_NOTICES) as never[] } }, orderBy: { createdAt: 'desc' }, take: limit }),
    prisma.payout.findMany({ where: { userId }, orderBy: { updatedAt: 'desc' }, take: limit }),
  ]);
  const usd = (v: Decimal.Value) => `$${toD(v).toDecimalPlaces(2).toNumber().toLocaleString('en-US')}`;
  const items = [
    ...accounts.map((a) => ({
      id: `account:${a.id}`,
      kind: 'account',
      title: `${name(a.id)} is ready`,
      // "$100K Challenge" plans already say "Challenge"; product plans (Elite, Breeze, ...) get the kind added
      body: `${usd(a.startingBalance.toString())} ${a.plan.name}${/challenge$/i.test(a.plan.name) ? '' : a.stage === 'FUNDED' ? ' funded account' : ' challenge'} is active.`,
      href: '/dashboard/accounts',
      time: a.createdAt.toISOString(),
    })),
    ...events.map((e) => ({
      id: `risk:${e.id}`,
      kind: 'risk',
      title: RISK_NOTICES[e.type].title,
      body: `${name(e.accountId)} · ${RISK_NOTICES[e.type].body}`,
      href: '/dashboard/accounts',
      time: e.createdAt.toISOString(),
    })),
    ...payouts.map((p) => ({
      id: `payout:${p.id}:${p.status}`,
      kind: 'payout',
      title: PAYOUT_NOTICES[p.status] ?? 'Payout update',
      body: `${usd(p.amount.toString())} from ${name(p.accountId)}${p.status === 'REJECTED' && p.rejectReason ? ` · ${p.rejectReason}` : ''}`,
      href: '/dashboard/payouts',
      time: p.updatedAt.toISOString(),
    })),
  ];
  return { items: items.sort((a, b) => b.time.localeCompare(a.time)).slice(0, limit) };
}

// Trader leaderboard (GET /trading/leaderboard): net trading result (realized PnL - fees) of every trader over the last
// `days` days, from the fills of all their accounts. Only profiles with leaderboardPublic are listed; the caller always
// gets their own position. Win rate = winning closes / (winning + losing closes); trades = closing fills.
export async function getLeaderboard(userId: string, days = 15, limit = 50) {
  const from = new Date(Date.now() - days * 86_400_000);
  const rows = await prisma.$queryRaw<{ userId: string; net: string; wins: bigint; losses: bigint; volume: string; trades: bigint }[]>`
    SELECT a."userId" AS "userId",
           SUM(f."realizedPnl" - f.fee)::text AS net,
           COUNT(*) FILTER (WHERE f."realizedPnl" > 0) AS wins,
           COUNT(*) FILTER (WHERE f."realizedPnl" < 0) AS losses,
           SUM(f.price * f.size)::text AS volume,
           COUNT(*) FILTER (WHERE f."realizedPnl" <> 0) AS trades
    FROM "Fill" f JOIN "TradingAccount" a ON a.id = f."accountId"
    WHERE f."createdAt" >= ${from}
    GROUP BY a."userId"`;
  const users = await prisma.user.findMany({
    where: { id: { in: rows.map((r) => r.userId) } },
    select: { id: true, username: true, displayName: true, avatar: true, leaderboardPublic: true },
  });
  const byId = new Map(users.map((u) => [u.id, u]));
  const ranked = rows
    .map((r) => ({ ...r, user: byId.get(r.userId) }))
    .filter((r) => r.user && (r.user.leaderboardPublic || r.userId === userId))
    .sort((a, b) => toD(b.net).cmp(toD(a.net)))
    .map((r, i) => {
      const closes = Number(r.wins) + Number(r.losses);
      return {
        rank: i + 1,
        userId: r.userId,
        name: r.user!.username ?? r.user!.displayName ?? 'trader',
        avatar: r.user!.avatar,
        pnl: toD(r.net).toDecimalPlaces(2).toNumber(),
        winRatePct: closes ? Math.round((Number(r.wins) / closes) * 10_000) / 100 : null,
        volume: toD(r.volume ?? 0).toDecimalPlaces(2).toNumber(),
        trades: Number(r.trades),
        isPublic: r.user!.leaderboardPublic,
      };
    });
  const strip = ({ userId: _id, isPublic: _p, ...row }: (typeof ranked)[number]) => row;
  return {
    period: { from: from.toISOString(), to: new Date().toISOString(), days },
    // A private caller keeps their real rank in "you" but is never listed
    rows: ranked.filter((r) => r.isPublic).slice(0, limit).map(strip),
    you: (() => {
      const me = ranked.find((r) => r.userId === userId);
      return me ? strip(me) : null;
    })(),
  };
}
