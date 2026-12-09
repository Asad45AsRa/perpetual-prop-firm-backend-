import type { ForcedCloseBatch, OrderSide, PositionSide, Prisma } from '@prisma/client';
import { logger } from '../../config/logger';
import type { Tx } from '../../config/prisma';
import { Decimal, toD, ZERO } from '../../utils/decimal';
import { priceFeed } from '../markets/price-feed';
import { recordAccountEvent } from '../trading/account-events';
import { FORCED_ATTEMPT_OFFSETS_MS, FORCED_MAX_ATTEMPTS, backstopPendingAlert, selectBackstopReference } from '../trading/engine/forced-close';
import { bestAsk, bestBid } from '../trading/engine/orderbook';
import { closingLegOf } from '../trading/engine/positions';
import { executeBackstop, executeForcedSlice, lockAccount } from '../trading/order-engine';

// =====================================================================
// Durable forced-close workflow (Risk V5.1 RE-14 .. RE-16, Trading V5.2 TE-20 .. TE-22).
//
// Risk AUTHORIZES the close (hard breach, maintenance margin, evaluation pass resolution, admin lock), Trading EXECUTES it:
//   1. The decision and the account status are persisted FIRST (by the caller, in its own transaction step).
//   2. A ForcedCloseBatch row stores the original quantity of every leg, so a crash or restart continues the SAME close and can
//      never close or charge twice (every depth slice has a unique attemptId).
//   3. At most THREE depth attempts on the fresh verified L2 book at 0 / 500 / 1000 ms. An attempt without a fresh verified book
//      is not counted. Partial slices are committed one by one and are final.
//   4. The residual that the book could not absorb is settled at a VERIFIED reference (Mark with a corroborator, or the Oracle
//      fallback), see selectBackstopReference. Without a verified reference the residual stays BACKSTOP_REFERENCE_PENDING:
//      no synthetic price, no timer based settlement. Alerts at +10 s (warning) and +60 s (critical).
//   5. The taker fee of the ordinary schedule is charged on every slice and on the backstop. There is no liquidation penalty.
// =====================================================================

export type ForcedCloseKind = 'BREACH' | 'MAINTENANCE' | 'PASS';

export interface ForcedLeg {
  marketId: string;
  symbol: string;
  // Side of the POSITION that is closed
  side: PositionSide;
  closeSide: OrderSide;
  leverage: number;
  // Quantities as decimal strings
  originalQty: string;
  closedQty: string;
  backstopQty: string;
  state: 'OPEN' | 'CLOSED';
}

export interface StepResult {
  batchId: string;
  accountId: string;
  kind: ForcedCloseKind;
  state: string;
  completed: boolean;
}

const legsOf = (batch: ForcedCloseBatch): ForcedLeg[] => (batch.legs as unknown as ForcedLeg[]) ?? [];

// Opens the durable close of every open position of the account and runs the first depth attempt at once.
// The caller holds the account lock and has already persisted the risk decision and the account status.
export async function startForcedClose(tx: Tx, accountId: string, kind: ForcedCloseKind, riskEventId?: string | null): Promise<ForcedCloseBatch> {
  await lockAccount(tx, accountId);
  // One open batch per account: a repeated trigger continues it instead of starting another one
  const open = await tx.forcedCloseBatch.findFirst({ where: { accountId, state: { not: 'COMPLETED' } } });
  if (open) return open;

  const positions = await tx.position.findMany({ where: { accountId, size: { gt: 0 } }, include: { market: { select: { symbol: true } } } });
  const legs: ForcedLeg[] = positions.map((p) => ({
    marketId: p.marketId,
    symbol: p.market.symbol,
    side: p.side,
    closeSide: p.side === 'LONG' ? 'SELL' : 'BUY',
    leverage: p.leverage,
    originalQty: toD(p.size).toFixed(),
    closedQty: '0',
    backstopQty: '0',
    state: 'OPEN',
  }));

  const batch = await tx.forcedCloseBatch.create({
    data: {
      accountId,
      kind,
      riskEventId: riskEventId ?? null,
      legs: legs as unknown as Prisma.InputJsonArray,
      state: legs.length === 0 ? 'COMPLETED' : 'IN_PROGRESS',
      completedAt: legs.length === 0 ? new Date() : null,
      uniqueKey: `${accountId}:${kind}:${Date.now()}:${Math.random().toString(36).slice(2, 8)}`,
    },
  });
  if (legs.length === 0) return batch;
  // decisionAt = when the risk decision opened this batch (the first depth attempt starts right after it)
  await recordAccountEvent(tx, accountId, 'FORCED_CLOSE', { batchId: batch.id, kind, decisionAt: batch.startedAt.toISOString(), legs: legs.map((l) => ({ symbol: l.symbol, side: l.side, qty: l.originalQty })) });
  await stepForcedClose(tx, batch.id, new Date());
  return tx.forcedCloseBatch.findUniqueOrThrow({ where: { id: batch.id } });
}

// Live reference inputs of one market for the backstop decision (ages in ms, null = no data).
function referenceInputs(symbol: string) {
  // TR-01: an UNVERIFIED mark (no source time and no approved receipt-time policy) is never a reference for a backstop decision
  const rawMark = priceFeed.getMark(symbol);
  const mark = rawMark && rawMark.timeBasis !== 'UNVERIFIED' ? rawMark : undefined;
  const book = priceFeed.getBook(symbol);
  const bid = book ? bestBid(book) : null;
  const ask = book ? bestAsk(book) : null;
  const now = Date.now();
  // The mark and the oracle come from the same context message, so they share one age (REST values are aged from the request time).
  // The book age is the effective age of the top of the book: time since receipt plus the extra delivery delay (source-time freshness).
  const ages = priceFeed.bookAgesMs(symbol, now);
  return {
    mark: mark?.mark ?? null,
    markAgeMs: mark ? priceFeed.markAgeMs(symbol, now) : null,
    oracle: mark?.oracle ?? null,
    oracleAgeMs: mark ? priceFeed.markAgeMs(symbol, now) : null,
    mid: bid && ask ? bid.plus(ask).div(2) : null,
    midAgeMs: ages ? Math.max(ages.top, ages.depth) : null,
  };
}

// One worker step of a batch: at most one depth attempt (when due), then the residual backstop once the three attempts are used.
// Idempotent and restart safe. Returns completed = true when every leg is flat (the batch row is then COMPLETED).
export async function stepForcedClose(tx: Tx, batchId: string, now: Date = new Date()): Promise<StepResult> {
  const head = await tx.forcedCloseBatch.findUniqueOrThrow({ where: { id: batchId }, select: { accountId: true } });
  await lockAccount(tx, head.accountId);
  let batch = await tx.forcedCloseBatch.findUniqueOrThrow({ where: { id: batchId } });
  const base = { batchId, accountId: batch.accountId, kind: batch.kind as ForcedCloseKind };
  if (batch.state === 'COMPLETED') return { ...base, state: batch.state, completed: true };

  const legs = legsOf(batch);
  const positions = await tx.position.findMany({ where: { accountId: batch.accountId, size: { gt: 0 } } });
  const openQtyOf = (l: ForcedLeg) => {
    const p = positions.find((x) => x.marketId === l.marketId && x.side === l.side);
    return p ? toD(p.size) : ZERO;
  };
  const ref = (l: ForcedLeg) => ({ accountId: batch.accountId, symbol: l.symbol, side: l.closeSide, originalQty: toD(l.originalQty), batchId: batch.id, leverage: l.leverage });

  // ---- depth attempts (0 / 500 / 1000 ms after the start, at most three, only with a fresh verified book) ----
  let attempts = batch.attempts;
  const due = attempts < FORCED_MAX_ATTEMPTS && now.getTime() - batch.startedAt.getTime() >= FORCED_ATTEMPT_OFFSETS_MS[attempts];
  if (due && legs.some((l) => openQtyOf(l).gt(0))) {
    let counted = false;
    for (const l of legs) {
      const openQty = openQtyOf(l);
      if (openQty.lte(0)) continue;
      const res = await executeForcedSlice(tx, { ...ref(l), attemptNo: attempts + 1, openQty });
      if (res.attempted) counted = true;
      if (res.filled.gt(0)) l.closedQty = toD(l.closedQty).plus(res.filled).toFixed();
    }
    if (counted) {
      attempts += 1;
      batch = await tx.forcedCloseBatch.update({ where: { id: batch.id }, data: { attempts, lastAttemptAt: now } });
    }
  }

  // ---- backstop of the residual after the third depth attempt ----
  const afterSlices = await tx.position.findMany({ where: { accountId: batch.accountId, size: { gt: 0 } } });
  const residualOf = (l: ForcedLeg) => {
    const p = afterSlices.find((x) => x.marketId === l.marketId && x.side === l.side);
    return p ? toD(p.size) : ZERO;
  };
  let pending = false;
  if (attempts >= FORCED_MAX_ATTEMPTS) {
    for (const l of legs) {
      const residual = residualOf(l);
      if (residual.lte(0)) continue;
      const input = referenceInputs(l.symbol);
      const choice = selectBackstopReference(input);
      if (choice.ok) {
        const res = await executeBackstop(tx, { ...ref(l), qty: residual, price: choice.price, source: choice.source });
        l.backstopQty = toD(l.backstopQty).plus(res.filled).toFixed();
        await tx.backstopEvidence.create({
          data: {
            batchId: batch.id,
            marketId: l.marketId,
            side: l.side,
            residualQty: residual.toFixed(),
            referencePrice: choice.price.toFixed(),
            source: choice.source,
            result: 'SETTLED',
            evidence: { deviations: choice.deviations, markAgeMs: input.markAgeMs, midAgeMs: input.midAgeMs, mark: input.mark?.toFixed() ?? null, oracle: input.oracle?.toFixed() ?? null, mid: input.mid?.toFixed() ?? null },
          },
        });
        await tx.riskEvent.create({ data: { accountId: batch.accountId, type: 'BACKSTOP_SETTLED', details: { batchId: batch.id, symbol: l.symbol, residualQty: residual.toFixed(), price: choice.price.toFixed(), source: choice.source } } });
        await recordAccountEvent(tx, batch.accountId, 'BACKSTOP', { batchId: batch.id, symbol: l.symbol, qty: residual.toFixed(), price: choice.price.toFixed(), source: choice.source });
      } else {
        pending = true;
        const seen = await tx.backstopEvidence.count({ where: { batchId: batch.id, marketId: l.marketId, result: 'PENDING' } });
        // One evidence row per pending leg; later checks only update the alert level
        if (seen === 0) {
          await tx.backstopEvidence.create({
            data: { batchId: batch.id, marketId: l.marketId, side: l.side, residualQty: residual.toFixed(), result: 'PENDING', evidence: { reason: choice.reason, deviations: choice.deviations, markAgeMs: input.markAgeMs, midAgeMs: input.midAgeMs } },
          });
        }
      }
    }
  }

  // ---- persist the leg state and the batch state (positions read again after the slices and the backstop) ----
  const finalPositions = await tx.position.findMany({ where: { accountId: batch.accountId, size: { gt: 0 } } });
  const finalResidualOf = (l: ForcedLeg) => {
    const p = finalPositions.find((x) => x.marketId === l.marketId && x.side === l.side);
    return p ? toD(p.size) : ZERO;
  };
  for (const l of legs) l.state = finalResidualOf(l).gt(0) ? 'OPEN' : 'CLOSED';
  const flatAfter = finalPositions.length === 0;

  if (flatAfter) {
    // B07: completedAt is taken AFTER every closing fill, ledger entry and backstop of this step was written, never from the time the
    // worker step started. It is also never earlier than the newest fill of the batch (clock reads inside one transaction can differ).
    const lastFill = await tx.fill.findFirst({ where: { accountId: batch.accountId, attemptId: { startsWith: `forced:${batch.id}:` } }, orderBy: { createdAt: 'desc' }, select: { createdAt: true } });
    const wallClock = new Date();
    const completedAt = lastFill && lastFill.createdAt.getTime() > wallClock.getTime() ? lastFill.createdAt : wallClock;
    await tx.forcedCloseBatch.update({ where: { id: batch.id }, data: { legs: legs as unknown as Prisma.InputJsonArray, state: 'COMPLETED', completedAt } });
    // Leave the carrier orders in a final state (they were kept out of the account clean-up while the close ran)
    await tx.order.updateMany({
      where: { accountId: batch.accountId, clientOrderId: { startsWith: `forced:${batch.id}:` }, status: { in: ['NEW', 'PARTIALLY_FILLED'] } },
      data: { status: 'FILLED', lifecycle: 'FILLED', reservedMargin: '0' },
    });
    return { ...base, state: 'COMPLETED', completed: true };
  }

  if (pending) {
    const since = batch.pendingSince ?? now;
    await tx.forcedCloseBatch.update({ where: { id: batch.id }, data: { legs: legs as unknown as Prisma.InputJsonArray, state: 'BACKSTOP_REFERENCE_PENDING', pendingSince: since } });
    // Escalating admin alerts, each level recorded once
    const level = backstopPendingAlert(now.getTime() - since.getTime());
    const first = !batch.pendingSince;
    if (first || level !== 'NONE') {
      const tag = first ? 'STARTED' : level;
      const already = await tx.riskEvent.count({ where: { accountId: batch.accountId, type: 'BACKSTOP_PENDING', AND: [{ details: { path: ['batchId'], equals: batch.id } }, { details: { path: ['level'], equals: tag } }] } });
      if (already === 0) {
        await tx.riskEvent.create({ data: { accountId: batch.accountId, type: 'BACKSTOP_PENDING', details: { batchId: batch.id, level: tag, pendingForMs: now.getTime() - since.getTime(), residual: legs.filter((l) => l.state === 'OPEN').map((l) => ({ symbol: l.symbol, qty: finalResidualOf(l).toFixed() })) } } });
        if (tag === 'CRITICAL') logger.error({ batchId: batch.id, accountId: batch.accountId }, 'Backstop reference still pending after 60 seconds');
        else logger.warn({ batchId: batch.id, accountId: batch.accountId, level: tag }, 'Forced close residual waits for a verified backstop reference');
      }
    }
    return { ...base, state: 'BACKSTOP_REFERENCE_PENDING', completed: false };
  }

  await tx.forcedCloseBatch.update({ where: { id: batch.id }, data: { legs: legs as unknown as Prisma.InputJsonArray, state: 'IN_PROGRESS' } });
  return { ...base, state: 'IN_PROGRESS', completed: false };
}

// Summary of everything a batch closed (for the risk event written when it completes).
export async function summarizeBatch(tx: Tx, batch: ForcedCloseBatch) {
  const fills = await tx.fill.findMany({
    where: { accountId: batch.accountId, attemptId: { startsWith: `forced:${batch.id}:` } },
    include: { market: { select: { symbol: true } } },
    orderBy: { createdAt: 'asc' },
  });
  return fills.map((f) => ({
    symbol: f.market.symbol,
    side: f.side,
    size: f.size.toString(),
    price: f.price.toString(),
    fee: f.fee.toString(),
    realizedPnl: f.realizedPnl.toString(),
    classification: f.classification,
  }));
}

// Open batches that need another worker step.
export async function openBatches(tx: Tx) {
  return tx.forcedCloseBatch.findMany({ where: { state: { not: 'COMPLETED' } }, orderBy: { startedAt: 'asc' }, take: 100, select: { id: true, accountId: true } });
}

export const totalClosedQty = (legs: ForcedLeg[]): Decimal => legs.reduce((s, l) => s.plus(toD(l.closedQty)).plus(toD(l.backstopQty)), ZERO);
export const closingLegSide = closingLegOf;