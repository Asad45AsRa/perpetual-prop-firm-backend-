import { logger } from '../../config/logger';
import { prisma } from '../../config/prisma';
import { Decimal, toD } from '../../utils/decimal';
import { evaluateAccount } from '../risk/risk.service';
import { postLedgerEntry } from '../ledger/ledger.service';
import { fundingCashflow } from '../trading/engine/calculations';
import { roundLedger } from '../trading/engine/fees';
import { recordAccountEvent } from '../trading/account-events';
import { lockAccount } from '../trading/order-engine';
import { tradingEvents } from '../trading/trading-events';
import { fetchFundingHistory, fetchMetaAndAssetCtxs } from './hyperliquid.client';
import { priceFeed } from './price-feed';

// =====================================================================
// Hourly funding (Calculation V5.1 CE-10 / CE-01, Risk V5.1 RE-18), matched to Hyperliquid:
//  * Funding is paid on every UTC hour boundary to positions that are STILL OPEN at that instant,
//    with NO pro-rata. Open 10:59:59 and still open at 11:00 = full payment. Closed before = nothing.
//  * amount = -(signed size) x oracle price x hourly rate. Positive rate: longs pay, shorts receive.
//  * Three steps: (1) at the boundary every open position gets a pending row (epoch quantity + verified oracle price),
//    (2) when the official rate is known the row is CONFIRMED: amount stored, not booked yet. A confirmed DEBIT is a
//        due-but-unbooked liability that is deducted from the equity ONCE, and the risk engine evaluates it immediately
//        (a funding debit can cross a hard floor without any trade),
//    (3) the cash flow is posted to the ledger and the liability is cleared in the same transaction (balance moves by the same amount).
//    A missing rate or oracle price is NEVER replaced by a guess: the row stays FUNDING_AWAITING_REFERENCE and is retried.
//  * Replay safe: one row per position and hour (unique key), one ledger entry per row (idempotency key), missing hours are
//    replayed in order. The quantity of the position epoch at the boundary is used, never the quantity at processing time.
// =====================================================================

const HOUR_MS = 3_600_000;
// How far from the boundary a published funding timestamp may be
const RATE_MATCH_WINDOW_MS = 10 * 60_000;
// Pending rows older than this raise an error log (needs a human)
const PENDING_ALERT_MS = 3 * HOUR_MS;

export const hourStartOf = (ms: number): Date => new Date(Math.floor(ms / HOUR_MS) * HOUR_MS);

// A capture that runs within this delay of the boundary may use the live positions and the live oracle price (they are the boundary
// values). A later capture (cron delay, restart, outage) must NOT: the quantity is rebuilt from the fill history and the oracle price is never
// taken from "now" (B09 / B10).
const LIVE_CAPTURE_MAX_DELAY_MS = 3_000;
// How many missed hours one recovery run replays
const MAX_REPLAY_HOURS = 72;

interface BoundaryRow {
  accountId: string;
  positionId: string;
  marketId: string;
  side: 'LONG' | 'SHORT';
  size: Decimal;
  epoch: number;
  symbol: string;
  hlKey: string;
}

// Position quantities at a PAST boundary, rebuilt from the append-only fill history (no guessing).
// A position that was not touched after the boundary still has its boundary quantity. A position that changed (closed, reduced, reopened)
// is rebuilt: opening fills add, closing fills subtract. A fill without a position side makes the rebuild impossible, the row is skipped
// and counted (it stays visible as a missed funding row instead of being booked with a guessed quantity).
async function reconstructBoundaryRows(hourStart: Date): Promise<{ rows: BoundaryRow[]; unresolved: number }> {
  const candidates = await prisma.position.findMany({
    where: { market: { fundingSupported: true }, OR: [{ size: { gt: 0 } }, { updatedAt: { gt: hourStart } }] },
    include: { market: { select: { symbol: true, hlKey: true } } },
  });
  const rows: BoundaryRow[] = [];
  let unresolved = 0;
  for (const p of candidates) {
    const base = { accountId: p.accountId, positionId: p.id, marketId: p.marketId, side: p.side, epoch: p.epoch, symbol: p.market.symbol, hlKey: p.market.hlKey };
    if (p.updatedAt.getTime() <= hourStart.getTime()) {
      if (toD(p.size).gt(0)) rows.push({ ...base, size: toD(p.size) });
      continue;
    }
    const fills = await prisma.fill.findMany({
      where: { accountId: p.accountId, marketId: p.marketId, createdAt: { lte: hourStart } },
      select: { side: true, size: true, positionSide: true },
      orderBy: { createdAt: 'asc' },
    });
    if (fills.some((f: { positionSide: string | null }) => f.positionSide == null)) {
      unresolved++;
      continue;
    }
    let qty = new Decimal(0);
    for (const f of fills as Array<{ side: string; size: unknown; positionSide: string | null }>) {
      if (f.positionSide !== p.side) continue;
      const opening = (p.side === 'LONG' && f.side === 'BUY') || (p.side === 'SHORT' && f.side === 'SELL');
      qty = opening ? qty.plus(toD(f.size as never)) : qty.minus(toD(f.size as never));
    }
    if (qty.gt(0)) rows.push({ ...base, size: qty });
  }
  return { rows, unresolved };
}

// Step 1: snapshot of the positions that are open at the boundary.
// LIVE (the call is made right at the boundary): the live positions and the live oracle price are the boundary values.
// RECONSTRUCTED (late call after a restart / outage): quantities come from the fill history and NO oracle price is guessed, the rows
// stay FUNDING_AWAITING_REFERENCE until an authoritative boundary reference exists. Every captured hour is recorded in FundingBoundary
// (also hours without positions) so a missed hour can be found and replayed (replayMissedFundingBoundaries).
export async function captureFundingBoundary(hourStart: Date, nowMs = Date.now()): Promise<number> {
  if (hourStart.getTime() > nowMs) return 0;
  const delayMs = nowMs - hourStart.getTime();
  const live = delayMs <= LIVE_CAPTURE_MAX_DELAY_MS;

  let rows: BoundaryRow[];
  let unresolved = 0;
  const oracleBySymbol = new Map<string, Decimal>();

  if (live) {
    const positions = await prisma.position.findMany({
      where: { size: { gt: 0 }, market: { fundingSupported: true } },
      include: { market: { select: { symbol: true, hlKey: true } } },
    });
    rows = positions.map((p) => ({ accountId: p.accountId, positionId: p.id, marketId: p.marketId, side: p.side, size: toD(p.size), epoch: p.epoch, symbol: p.market.symbol, hlKey: p.market.hlKey }));

    // Oracle price: the live feed, or one REST call when the feed has no fresh value. A REST value counts only when the request was SENT
    // inside the live window, otherwise it is not a boundary value.
    const missing = rows.filter((p) => !priceFeed.isMarkFresh(p.symbol));
    for (const p of rows) {
      const mark = priceFeed.isMarkFresh(p.symbol) ? priceFeed.getMark(p.symbol) : undefined;
      if (mark) oracleBySymbol.set(p.symbol, mark.oracle);
    }
    if (missing.length > 0) {
      try {
        const { ctxs, requestedAt } = await fetchMetaAndAssetCtxs();
        if (requestedAt - hourStart.getTime() <= LIVE_CAPTURE_MAX_DELAY_MS * 2) {
          for (const p of missing) {
            const ctx = ctxs.get(p.hlKey);
            if (ctx) oracleBySymbol.set(p.symbol, new Decimal(ctx.oraclePx));
          }
        } else {
          logger.error({ hourStart: hourStart.toISOString() }, 'Funding oracle REST fallback was too late to be a boundary value, rows stay without oracle');
        }
      } catch (err) {
        logger.warn({ err }, 'Could not load oracle prices for funding, rows stay without oracle');
      }
    }
  } else {
    const rebuilt = await reconstructBoundaryRows(hourStart);
    rows = rebuilt.rows;
    unresolved = rebuilt.unresolved;
    logger.warn({ hourStart: hourStart.toISOString(), delayMs, rows: rows.length, unresolved }, 'Funding boundary captured late: quantities rebuilt from fills, oracle price NOT guessed');
  }

  let created = 0;
  if (rows.length > 0) {
    const result = await prisma.fundingPayment.createMany({
      data: rows.map((p) => ({
        accountId: p.accountId,
        positionId: p.positionId,
        marketId: p.marketId,
        hourStart,
        side: p.side,
        size: p.size.toFixed(),
        epoch: p.epoch,
        oraclePrice: oracleBySymbol.get(p.symbol)?.toFixed() ?? null,
      })),
      skipDuplicates: true,
    });
    created = result.count;
  }
  // The hour is only recorded as captured when every position could be resolved: an unresolved hour is retried by the next replay
  if (unresolved === 0) {
    await prisma.fundingBoundary.createMany({ data: [{ hourStart, mode: live ? 'LIVE' : 'RECONSTRUCTED', positions: rows.length }], skipDuplicates: true });
  } else {
    logger.error({ hourStart: hourStart.toISOString(), unresolved }, 'FUNDING BOUNDARY INCOMPLETE: positions without a position side on their fills cannot be rebuilt');
  }
  logger.info({ hourStart: hourStart.toISOString(), created, mode: live ? 'LIVE' : 'RECONSTRUCTED' }, 'Funding boundary captured');
  return created;
}

// Finds every UTC hour boundary that was never captured (server down, deploy over the boundary, failed job) and captures it from the
// fill history, oldest first. Safe to run any time and on several instances: payments are unique per position and hour.
export async function replayMissedFundingBoundaries(nowMs = Date.now()): Promise<number> {
  const currentHour = hourStartOf(nowMs).getTime();
  const lastBoundary = await prisma.fundingBoundary.findFirst({ orderBy: { hourStart: 'desc' }, select: { hourStart: true } });
  let startMs: number;
  if (lastBoundary) {
    startMs = lastBoundary.hourStart.getTime() + HOUR_MS;
  } else {
    // First run after this feature was added: continue after the newest payment that already exists, never replay all history
    const lastPayment = await prisma.fundingPayment.findFirst({ orderBy: { hourStart: 'desc' }, select: { hourStart: true } });
    startMs = lastPayment ? lastPayment.hourStart.getTime() + HOUR_MS : currentHour;
  }
  startMs = Math.max(startMs, currentHour - MAX_REPLAY_HOURS * HOUR_MS);

  let replayed = 0;
  for (let h = startMs; h <= currentHour; h += HOUR_MS) {
    await captureFundingBoundary(new Date(h), nowMs);
    replayed++;
  }
  if (replayed > 0) logger.info({ replayed }, 'Missed funding boundaries replayed');
  return replayed;
}

// Funding rows that still wait for an authoritative rate or oracle price (for admin screens and alerts). Nothing is guessed for them.
export async function fundingAwaitingReference(limit = 100) {
  return prisma.fundingPayment.findMany({
    where: { appliedAt: null, OR: [{ rate: null }, { oraclePrice: null }] },
    orderBy: { hourStart: 'asc' },
    take: limit,
    select: { id: true, accountId: true, marketId: true, hourStart: true, rate: true, oraclePrice: true },
  });
}

// Stores the official rate of one market and hour when it is known. Returns it (or null).
async function ensureRate(market: { id: string; hlKey: string }, hourStart: Date): Promise<Decimal | null> {
  const stored = await prisma.fundingRate.findUnique({ where: { marketId_hourStart: { marketId: market.id, hourStart } } });
  if (stored) return toD(stored.rate);

  const start = hourStart.getTime();
  const history = await fetchFundingHistory(market.hlKey, start - RATE_MATCH_WINDOW_MS, start + RATE_MATCH_WINDOW_MS);
  // The entry closest to the boundary
  const entry = history
    .filter((e) => Math.abs(e.time - start) <= RATE_MATCH_WINDOW_MS)
    .sort((a, b) => Math.abs(a.time - start) - Math.abs(b.time - start))[0];
  if (!entry) return null;

  await prisma.fundingRate.createMany({ data: [{ marketId: market.id, hourStart, rate: entry.fundingRate }], skipDuplicates: true });
  return new Decimal(entry.fundingRate);
}

// Step 2 + 3: confirm every pending funding row whose rate and oracle price are known, evaluate the risk rules on the confirmed
// liabilities, then book the cash flow. Rows that stay unbooked (crash between the steps) are booked by the next run.
export async function applyPendingFunding(now = Date.now()): Promise<number> {
  // Give Hyperliquid a few seconds to publish the rate of the hour that just ended
  const cutoff = new Date(now - 5_000);
  const pending = await prisma.fundingPayment.findMany({
    where: { appliedAt: null, rate: null, hourStart: { lte: cutoff } },
    include: { market: { select: { id: true, hlKey: true, symbol: true } } },
    orderBy: { hourStart: 'asc' },
    take: 500,
  });

  const rates = new Map<string, Decimal | null>();
  const confirmedAccounts = new Set<string>();

  for (const row of pending) {
    const key = `${row.marketId}:${row.hourStart.toISOString()}`;
    if (!rates.has(key)) {
      try {
        rates.set(key, await ensureRate(row.market, row.hourStart));
      } catch (err) {
        logger.warn({ err, symbol: row.market.symbol }, 'Could not load the funding rate');
        rates.set(key, null);
      }
    }
    const rate = rates.get(key);

    if (!rate || !row.oraclePrice) {
      // FUNDING_AWAITING_REFERENCE: nothing is charged and nothing is guessed
      if (now - row.hourStart.getTime() > PENDING_ALERT_MS) {
        logger.error({ paymentId: row.id, symbol: row.market.symbol, hourStart: row.hourStart, hasRate: !!rate, hasOracle: !!row.oraclePrice, status: 'FUNDING_AWAITING_REFERENCE' }, 'FUNDING STILL PENDING, needs review');
      }
      continue;
    }

    const amount = roundLedger(fundingCashflow(row.side, toD(row.size), toD(row.oraclePrice), rate));
    // Step 2: confirm (rate + amount stored, appliedAt stays null). A negative amount is now a due-but-unbooked liability.
    const confirmed = await prisma.$transaction(async (tx) => {
      await lockAccount(tx, row.accountId);
      const fresh = await tx.fundingPayment.findUnique({ where: { id: row.id } });
      if (!fresh || fresh.appliedAt || fresh.rate) return false;
      await tx.fundingPayment.update({ where: { id: row.id }, data: { rate: rate.toFixed(), amount: amount.toFixed() } });
      return true;
    });
    if (confirmed) confirmedAccounts.add(row.accountId);
  }

  // The committed funding event is evaluated immediately: a funding debit can cross the daily / static floor on its own
  for (const accountId of confirmedAccounts) {
    await evaluateAccount(accountId).catch((err) => logger.error({ err, accountId }, 'Risk check after funding confirmation failed'));
  }

  // Step 3: book every confirmed, unbooked row (also the ones of an earlier interrupted run)
  const toBook = await prisma.fundingPayment.findMany({
    where: { appliedAt: null, rate: { not: null }, amount: { not: null }, hourStart: { lte: cutoff } },
    include: { market: { select: { symbol: true } } },
    orderBy: { hourStart: 'asc' },
    take: 500,
  });
  let applied = 0;
  const booked = new Set<string>();
  for (const row of toBook) {
    const done = await prisma.$transaction(async (tx) => {
      await lockAccount(tx, row.accountId);
      // Re-read after the lock: another worker may have posted it already
      const fresh = await tx.fundingPayment.findUnique({ where: { id: row.id } });
      if (!fresh || fresh.appliedAt || fresh.amount == null) return false;
      const amount = toD(fresh.amount);
      // Balance and liability move together: the ledger entry and appliedAt are written atomically
      if (!amount.isZero()) {
        await postLedgerEntry(tx, {
          accountId: row.accountId,
          type: 'FUNDING',
          amount,
          refType: 'funding',
          refId: row.id,
          idempotencyKey: `funding:${row.positionId}:${row.hourStart.toISOString()}`,
          description: `Funding ${row.market.symbol} ${row.hourStart.toISOString()}`,
        });
      }
      await tx.fundingPayment.update({ where: { id: row.id }, data: { appliedAt: new Date() } });
      await recordAccountEvent(tx, row.accountId, 'FUNDING', { fundingId: row.id, symbol: row.market.symbol, hourStart: row.hourStart.toISOString(), amount: amount.toFixed() });
      return true;
    });
    if (done) {
      applied++;
      booked.add(row.accountId);
    }
  }
  for (const accountId of booked) tradingEvents.accountChanged(accountId, 'fill');
  if (applied > 0) logger.info({ applied }, 'Funding applied');
  return applied;
}