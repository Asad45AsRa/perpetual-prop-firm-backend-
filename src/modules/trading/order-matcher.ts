import { env, staleMarkMs } from '../../config/env';
import { logger } from '../../config/logger';
import { prisma } from '../../config/prisma';
import { toD } from '../../utils/decimal';
import { priceFeed } from '../markets/price-feed';
import { evaluateAccount } from '../risk/risk.service';
import { DepthAllocator } from './engine/execution';
import { isBookMarketable, isTriggered, type Quote, type TriggerOrderType } from './engine/matching';
import { PROTECTIVE_WINDOW_MS } from './engine/protective';
import { bestAsk, bestBid } from './engine/orderbook';
import { recordAccountEvent } from './account-events';
import { ACTIVE_STATUSES, cancelOrderRow, lockAccount, processWorkingOrder } from './order-engine';
import { tradingEvents } from './trading-events';

// =====================================================================
// Order matcher: the background worker that fills resting limit orders, fires stop / stop-limit / take-profit /
// stop-loss orders and expires limit orders against the verified Hyperliquid feed (Trading Engine V5.2).
//
//  * Runs every ORDER_MATCHER_INTERVAL_MS, plus immediately for symbols whose book or mark changed.
//  * Looks only at markets whose book (<= 2 s) AND mark (<= 5 s) are fresh. Stale data = no fills, no triggers.
//  * Fills come from the L2 book (all-or-none VWAP), never from a Mark touch. The Mark only TRIGGERS stop / TP / SL orders.
//  * Cheap in-memory pre-filter first, the database transaction (account lock) only for orders that can fill or trigger.
//  * Deterministic order inside one snapshot: protective exits first (stop loss before take profit of the same OCO group),
//    then ordinary orders by age. One DepthAllocator per sweep stops two virtual orders from claiming the same depth.
//  * Safe to run next to user requests and on several instances: every order is re-read after the account row lock, and
//    fills / ledger entries are idempotent.
// =====================================================================

const ENTRY_TYPES = ['LIMIT', 'STOP_MARKET', 'STOP_LIMIT', 'TAKE_PROFIT', 'STOP_LOSS'] as const;
const CLEANUP_EVERY_MS = 5_000;
const EXPIRY_EVERY_MS = 1_000;
const FULL_SWEEP_EVERY_MS = 2_000;

const dirty = new Set<string>();
// Receive time of the last mark this matcher processed per symbol (outage detection)
const lastMarkAt = new Map<string, number>();
let timer: NodeJS.Timeout | null = null;
let running = false;
let lastCleanup = 0;
let lastExpiry = 0;
let lastFullSweep = 0;

const onBook = (book: { symbol: string }) => void dirty.add(book.symbol);
const onMark = (mark: { symbol: string }) => void dirty.add(mark.symbol);

// Working orders must never outlive the state that allows them.
async function cleanup() {
  const reason = { status: 'CANCELED' as const, lifecycle: 'CANCELLED', reservedMargin: '0' };
  // The reduce-only orders of a PASS_CANDIDATE account stay (positions are being resolved). Forced-close carrier orders stay too.
  const notForced = { OR: [{ lifecycle: null }, { lifecycle: { not: 'FORCED_CLOSE_IN_PROGRESS' } }] };
  const inactive = await prisma.order.updateMany({
    where: {
      status: { in: [...ACTIVE_STATUSES] },
      AND: [notForced, { OR: [{ account: { status: { notIn: ['ACTIVE', 'PASS_CANDIDATE'] } } }, { account: { status: 'PASS_CANDIDATE' }, reduceOnly: false }] }],
    },
    data: { ...reason, cancelReason: 'ACCOUNT_INACTIVE' },
  });
  const disabled = await prisma.order.updateMany({
    where: { status: { in: [...ACTIVE_STATUSES] }, market: { isEnabled: false } },
    data: { ...reason, cancelReason: 'MARKET_DISABLED' },
  });
  const closeOnly = await prisma.order.updateMany({
    where: { status: { in: [...ACTIVE_STATUSES] }, reduceOnly: false, market: { isCloseOnly: true } },
    data: { ...reason, cancelReason: 'MARKET_CLOSE_ONLY' },
  });
  const total = inactive.count + disabled.count + closeOnly.count;
  if (total > 0) logger.info({ inactive: inactive.count, disabled: disabled.count, closeOnly: closeOnly.count }, 'Orders cancelled by cleanup');
}

// Cancels resting limit orders whose expiry has passed (5m / 1h / 24h / 30d) and releases their margin reservation once.
// Does not depend on prices, so it also works while the feed is down.
export async function expireOrders(now = new Date()): Promise<number> {
  const due = await prisma.order.findMany({
    where: { status: { in: [...ACTIVE_STATUSES] }, expiresAt: { lte: now } },
    select: { id: true, accountId: true },
  });
  if (due.length === 0) return 0;

  let count = 0;
  for (const o of due) {
    // Each order under its account lock: a fill that won the race is never overwritten by the expiry
    const expired = await prisma.$transaction(async (tx) => {
      await lockAccount(tx, o.accountId);
      const fresh = await tx.order.findUnique({ where: { id: o.id }, select: { status: true, expiresAt: true } });
      if (!fresh || !ACTIVE_STATUSES.includes(fresh.status as 'NEW') || !fresh.expiresAt || fresh.expiresAt > now) return false;
      await cancelOrderRow(tx, o.id, 'EXPIRED');
      return true;
    });
    if (expired) count++;
  }
  for (const accountId of new Set(due.map((o) => o.accountId))) tradingEvents.accountChanged(accountId, 'cancel');
  return count;
}

// A triggered Market TP / SL that has not closed within 30 s becomes PROTECTIVE_EXIT_PENDING and raises ONE admin notice,
// also while the whole feed is down (the order worker itself needs fresh data and cannot report that).
export async function alertStalledProtectives(now = new Date()): Promise<number> {
  const stalled = await prisma.order.findMany({
    where: {
      status: { in: [...ACTIVE_STATUSES] },
      type: { in: ['TAKE_PROFIT', 'STOP_LOSS'] },
      triggeredAt: { lte: new Date(now.getTime() - PROTECTIVE_WINDOW_MS) },
      pendingAlertedAt: null,
    },
    select: { id: true, accountId: true },
  });
  let count = 0;
  for (const o of stalled) {
    await prisma.$transaction(async (tx) => {
      await lockAccount(tx, o.accountId);
      const fresh = await tx.order.findUnique({ where: { id: o.id }, include: { market: { select: { symbol: true } } } });
      if (!fresh || !ACTIVE_STATUSES.includes(fresh.status as 'NEW') || fresh.pendingAlertedAt) return;
      await tx.order.update({ where: { id: o.id }, data: { lifecycle: 'PROTECTIVE_EXIT_PENDING', pendingReason: 'PROTECTIVE_EXIT_PENDING', pendingAlertedAt: now, version: { increment: 1 } } });
      await tx.riskEvent.create({ data: { accountId: o.accountId, type: 'PROTECTIVE_EXIT_PENDING', details: { orderId: o.id, symbol: fresh.market.symbol, remaining: toD(fresh.size).minus(toD(fresh.filledSize)).toFixed(), triggeredAt: fresh.triggeredAt?.toISOString() ?? null } } });
      await recordAccountEvent(tx, o.accountId, 'PROTECTIVE_EXIT_PENDING', { orderId: o.id });
      count++;
    });
  }
  return count;
}

// Markets that have working orders, cached for a few seconds so a stale market costs no query on every sweep
let workingSymbols = new Set<string>();
let workingSymbolsAt = 0;
async function hasWorkingOrders(symbol: string): Promise<boolean> {
  const now = Date.now();
  if (now - workingSymbolsAt > 3_000) {
    workingSymbolsAt = now;
    try {
      const rows = await prisma.order.findMany({
        where: { status: { in: [...ACTIVE_STATUSES] } },
        select: { market: { select: { symbol: true } } },
        distinct: ['marketId'],
      });
      workingSymbols = new Set(rows.map((r: { market: { symbol: string } }) => r.market.symbol));
    } catch {
      // keep the previous set, the next sweep tries again
    }
  }
  return workingSymbols.has(symbol);
}

// One sweep over the working orders of one market. Returns the number of orders that were processed.
export async function sweepSymbol(symbol: string): Promise<number> {
  if (!priceFeed.isFresh(symbol)) {
    // Resting orders need a fresh full depth to be filled: keep it fresh for markets that have working orders
    if (await hasWorkingOrders(symbol)) priceFeed.requestDepth(symbol);
    return 0;
  }
  const book = priceFeed.getBook(symbol);
  const mark = priceFeed.getMark(symbol);
  if (!book || !mark) return 0;

  // First fresh mark after an outage, a long silence or a restart
  const previous = lastMarkAt.get(symbol);
  const afterGap = previous == null || mark.receivedAt - previous >= staleMarkMs;

  const market = await prisma.market.findUnique({ where: { symbol } });
  if (!market || !market.isEnabled || market.isHalted) return 0;

  const q: Quote = { bid: bestBid(book), ask: bestAsk(book), mark: mark.mark };
  const orders = await prisma.order.findMany({
    where: { marketId: market.id, status: { in: [...ACTIVE_STATUSES] }, type: { in: [...ENTRY_TYPES] } },
    orderBy: { createdAt: 'asc' },
    select: { id: true, accountId: true, type: true, side: true, limitPrice: true, triggerPrice: true, triggeredAt: true, createdAt: true, ocoGroupId: true },
  });

  // Deterministic priority inside one snapshot: protective exits (stop loss first), then everything else by age
  const rank = (t: string) => (t === 'STOP_LOSS' ? 0 : t === 'TAKE_PROFIT' ? 1 : 2);
  orders.sort((a, b) => rank(a.type) - rank(b.type) || a.createdAt.getTime() - b.createdAt.getTime());
  // One allocator per sweep: orders of this snapshot never claim the same simulated depth twice
  const allocator = new DepthAllocator(symbol, book.seq);

  const touched = new Set<string>();
  let processed = 0;

  for (const o of orders) {
    let ready: boolean;
    if (o.type === 'LIMIT') {
      // Only the verified BOOK decides: the order is looked at when the best opposite price reaches its limit (a resting order and
      // a marketable order that still waits for full depth alike). A Mark touch proves nothing.
      ready = isBookMarketable(o.side, toD(o.limitPrice!), q);
    } else if (o.type === 'STOP_LIMIT') {
      ready = !!o.triggeredAt || isTriggered('STOP_LIMIT', o.side, toD(o.triggerPrice!), q);
    } else {
      ready = !!o.triggeredAt || isTriggered(o.type as TriggerOrderType, o.side, toD(o.triggerPrice!), q);
    }
    if (!ready) continue;

    try {
      const outcome = await prisma.$transaction((tx) => processWorkingOrder(tx, o.id, { afterGap, allocator }), { timeout: 10_000, maxWait: 5_000 });
      processed++;
      if (outcome.filled.gt(0)) touched.add(o.accountId);
    } catch (err) {
      logger.error({ err, orderId: o.id, symbol }, 'Order matcher failed for one order');
    }
  }

  lastMarkAt.set(symbol, mark.receivedAt);

  // New equity after fills: announce the change to the terminals and check the account rules once per account
  for (const accountId of touched) {
    tradingEvents.accountChanged(accountId, 'fill');
    await evaluateAccount(accountId).catch((err) => logger.error({ err, accountId }, 'Risk check after fill failed'));
  }
  return processed;
}

async function tick() {
  if (running) return; // never overlap with the previous run
  running = true;
  try {
    const now = Date.now();
    const full = now - lastFullSweep >= FULL_SWEEP_EVERY_MS;
    if (full) lastFullSweep = now;
    const symbols = full ? priceFeed.trackedSymbols() : [...dirty].filter((s) => priceFeed.trackedSymbols().includes(s));
    dirty.clear();

    for (const symbol of symbols) await sweepSymbol(symbol);

    if (now - lastExpiry >= EXPIRY_EVERY_MS) {
      lastExpiry = now;
      await expireOrders();
      await alertStalledProtectives();
    }
    if (now - lastCleanup >= CLEANUP_EVERY_MS) {
      lastCleanup = now;
      await cleanup();
    }
  } catch (err) {
    logger.error({ err }, 'Order matcher tick failed');
  } finally {
    running = false;
  }
}

export function startOrderMatcher() {
  if (timer) return;
  priceFeed.on('book', onBook);
  priceFeed.on('mark', onMark);
  timer = setInterval(() => void tick(), env.ORDER_MATCHER_INTERVAL_MS);
  logger.info({ intervalMs: env.ORDER_MATCHER_INTERVAL_MS }, 'Order matcher started');
}

export function stopOrderMatcher() {
  if (timer) clearInterval(timer);
  timer = null;
  priceFeed.off('book', onBook);
  priceFeed.off('mark', onMark);
}