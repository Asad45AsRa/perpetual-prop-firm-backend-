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

// Step 1: snapshot of the positions that are open at the boundary.
export async function captureFundingBoundary(hourStart: Date): Promise<number> {
  const positions = await prisma.position.findMany({
    where: { size: { gt: 0 }, market: { fundingSupported: true } },
    include: { market: { select: { symbol: true, hlKey: true } } },
  });
  if (positions.length === 0) return 0;

  // Oracle price: the live feed, or one REST call when the feed has no fresh value
  const oracleBySymbol = new Map<string, Decimal>();
  const missing = positions.filter((p) => !priceFeed.isMarkFresh(p.market.symbol));
  for (const p of positions) {
    const live = priceFeed.isMarkFresh(p.market.symbol) ? priceFeed.getMark(p.market.symbol) : undefined;
    if (live) oracleBySymbol.set(p.market.symbol, live.oracle);
  }
  if (missing.length > 0) {
    try {
      const { ctxs } = await fetchMetaAndAssetCtxs();
      for (const p of missing) {
        const ctx = ctxs.get(p.market.hlKey);
        if (ctx) oracleBySymbol.set(p.market.symbol, new Decimal(ctx.oraclePx));
      }
    } catch (err) {
      logger.warn({ err }, 'Could not load oracle prices for funding, rows stay without oracle');
    }
  }

  const result = await prisma.fundingPayment.createMany({
    data: positions.map((p) => ({
      accountId: p.accountId,
      positionId: p.id,
      marketId: p.marketId,
      hourStart,
      side: p.side,
      size: p.size,
      epoch: p.epoch,
      oraclePrice: oracleBySymbol.get(p.market.symbol)?.toFixed() ?? null,
    })),
    skipDuplicates: true,
  });
  logger.info({ hourStart: hourStart.toISOString(), created: result.count }, 'Funding boundary captured');
  return result.count;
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
