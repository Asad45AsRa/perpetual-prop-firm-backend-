import { createHash } from 'crypto';
import { env } from '../../config/env';
import { logger } from '../../config/logger';
import { prisma } from '../../config/prisma';
import { Decimal, toD } from '../../utils/decimal';
import { audit } from '../audit/audit.service';
import { ACCOUNT_FUNDING_GATE_AFTER_MS } from '../risk/readiness';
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
//
// Corrections of the Engine QA follow-up (CL-01 / CL-02 / CL-03):
//  * CL-01 Immutable hourly position facts (FundingBoundaryPosition) are written at the live capture. A late capture first uses those
//    facts; otherwise the quantity AND the epoch at the boundary are replayed from the canonical fill history (ordered by createdAt, id;
//    a fill at exactly the boundary counts as BEFORE it) and the replay must end exactly at the current position size, or the position
//    stays unresolved. Current size is never substituted for a historical fact.
//  * CL-02 Verified Oracle observations are stored durably (market, economic time, source, receive time, provenance, integrity hash).
//    A pending row is hydrated only from such an observation (or an owner-approved historical provider), never from the present Oracle.
//  * CL-03 A contiguous verified watermark and an explicit gap scan replace the 72 hour cut-off (72 is only a batch size now). Capture,
//    reference, settlement and risk evaluation are tracked separately per hour. Pending rows use backoff and pagination, so a backlog of
//    unresolved early rows never blocks later resolvable rows.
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
// CL-02: an externally supplied historical Oracle value must carry a source time this close to the boundary
const ORACLE_REFERENCE_WINDOW_MS = LIVE_CAPTURE_MAX_DELAY_MS * 2;
// CL-03: how many MISSING hours one replay run captures. A batch size only: older gaps are processed by the next runs, nothing is cut off.
const MAX_REPLAY_HOURS = env.FUNDING_REPLAY_BATCH_HOURS;
// CL-03: page size and page budget of one pending-row run, and the retry backoff of rows that wait for a reference
const PENDING_PAGE_SIZE = 500;
const MAX_PENDING_PAGES = 20;
const BACKOFF_BASE_MS = 30_000;
const BACKOFF_MAX_MS = 6 * HOUR_MS;
// CL-03: hours one watermark run may verify
const MAX_WATERMARK_STEPS = 5_000;
const WATERMARK_ID = 'global';

// ----------------------------- CL-02: Oracle observations -----------------------------

// Optional authoritative historical Oracle source. Hyperliquid offers no historical Oracle query, so none is registered by default
// and historical availability is NOT assumed. An owner-approved provider can be registered at start-up (registerHistoricalOracleProvider,
// or the FUNDING_ORACLE_PROVIDER_URL adapter below). CL-02: the answer must echo the exact instrument and the economic boundary it belongs to,
// carry a source time, a positive finite price and raw provenance evidence, otherwise it is rejected.
export type HistoricalOracleProvider = (args: { marketId: string; symbol: string; hlKey: string; hourStart: Date }) => Promise<{
  price: string;
  sourceTime: number;
  source: string;
  // Exact instrument (Hyperliquid coin key or symbol) and the boundary (ms) the value is for
  instrument: string;
  economicTime: number;
  // Raw evidence of the provider (response body, request id, signature ...). Required: a value without provenance is not accepted.
  provenance: unknown;
} | null>;
let historicalOracleProvider: HistoricalOracleProvider | null = null;
export function registerHistoricalOracleProvider(provider: HistoricalOracleProvider | null) {
  historicalOracleProvider = provider;
}

// Owner-approved HTTPS adapter (only when FUNDING_ORACLE_PROVIDER_URL is set). Contract: GET <url>?instrument=<hlKey>&time=<boundary ms>
// answers JSON { price, sourceTime, instrument, economicTime, source?, ...raw evidence }. Nothing is registered when the variable is empty.
function registerConfiguredHistoricalOracleProvider() {
  const url = env.FUNDING_ORACLE_PROVIDER_URL;
  if (!url) return;
  if (!url.startsWith('https://')) {
    logger.error({ url }, 'FUNDING_ORACLE_PROVIDER_URL must be an https URL, no historical Oracle provider was registered');
    return;
  }
  registerHistoricalOracleProvider(async ({ hlKey, hourStart }) => {
    const target = new URL(url);
    target.searchParams.set('instrument', hlKey);
    target.searchParams.set('time', String(hourStart.getTime()));
    const res = await fetch(target, { signal: AbortSignal.timeout(env.HYPERLIQUID_TIMEOUT_MS) });
    if (!res.ok) throw new Error(`Historical Oracle provider answered HTTP ${res.status}`);
    const body = (await res.json()) as Record<string, unknown> | null;
    if (!body || typeof body !== 'object') return null;
    return {
      price: String(body.price ?? ''),
      sourceTime: Number(body.sourceTime),
      source: typeof body.source === 'string' && body.source ? body.source : env.FUNDING_ORACLE_PROVIDER_NAME,
      instrument: String(body.instrument ?? ''),
      economicTime: Number(body.economicTime),
      provenance: { providerUrl: url, requestedInstrument: hlKey, requestedTime: hourStart.toISOString(), raw: body },
    };
  });
  logger.info({ provider: env.FUNDING_ORACLE_PROVIDER_NAME }, 'Historical Oracle provider registered');
}
registerConfiguredHistoricalOracleProvider();

// Basis point distance of two prices (null when the base is not positive)
const bpsApart = (a: Decimal, b: Decimal): Decimal | null => (b.gt(0) ? a.minus(b).abs().div(b).mul(10_000) : null);

const oracleHash = (marketId: string, economicTime: Date, price: Decimal, source: string, receivedAt: Date): string =>
  createHash('sha256').update([marketId, economicTime.toISOString(), price.toFixed(), source, receivedAt.toISOString()].join('|')).digest('hex');

// Higher priority first: an approved external historical reference, then the live websocket value, then the REST value
const sourceRank = (source: string): number => (source.startsWith('EXTERNAL:') ? 0 : source === 'WS_MARK' ? 1 : 2);
// CL-02: a manual PROPOSAL is evidence only. It becomes usable solely through the dual-approved EXTERNAL:MANUAL_DUAL_APPROVED observation.
const MANUAL_PROPOSAL_SOURCE = 'MANUAL_PROPOSAL';
const MANUAL_APPROVED_SOURCE = 'EXTERNAL:MANUAL_DUAL_APPROVED';

async function saveOracleObservations(
  entries: Array<{ marketId: string; economicTime: Date; price: Decimal; source: string; sourceTime: Date | null; receivedAt: Date; provenance: unknown }>,
): Promise<void> {
  if (entries.length === 0) return;
  await prisma.fundingOracleObservation.createMany({
    data: entries.map((e) => ({
      marketId: e.marketId,
      economicTime: e.economicTime,
      oraclePrice: e.price.toFixed(),
      source: e.source,
      sourceTime: e.sourceTime,
      receivedAt: e.receivedAt,
      provenance: e.provenance as never,
      integrityHash: oracleHash(e.marketId, e.economicTime, e.price, e.source, e.receivedAt),
    })),
    skipDuplicates: true,
  });
}

interface PendingRowRef {
  id: string;
  accountId: string;
  marketId: string;
  hourStart: Date;
  market: { id: string; hlKey: string; symbol: string };
}

// CL-02: why a row is still pending, kept as durable audit evidence (the row itself stays pending, nothing is guessed or booked as zero).
// Rows are retried with backoff, so this is written at most once per retry.
async function recordPendingReason(row: PendingRowRef, why: string): Promise<void> {
  await audit({
    action: 'funding.reference_pending',
    entity: 'FundingPayment',
    entityId: row.id,
    metadata: { reason: why, accountId: row.accountId, marketId: row.marketId, symbol: row.market.symbol, hourStart: row.hourStart.toISOString(), checkedAt: new Date().toISOString() },
  }).catch((err) => logger.warn({ err, paymentId: row.id }, 'Could not record the pending reason'));
}

// Fills the missing Oracle of one pending row from DURABLE evidence only. The observation must belong to the same market and the same
// boundary hour and must pass its integrity hash. The value is written once (only while the row has no Oracle) under the account lock.
async function hydrateOracle(row: PendingRowRef): Promise<Decimal | null> {
  const load = async () => {
    const observations = await prisma.fundingOracleObservation.findMany({ where: { marketId: row.marketId, economicTime: row.hourStart } });
    const valid = observations.filter(
      (o) =>
        o.marketId === row.marketId &&
        o.economicTime.getTime() === row.hourStart.getTime() &&
        toD(o.oraclePrice).gt(0) &&
        o.source !== MANUAL_PROPOSAL_SOURCE &&
        o.integrityHash === oracleHash(o.marketId, o.economicTime, toD(o.oraclePrice), o.source, o.receivedAt),
    );
    if (valid.length < observations.length) logger.error({ paymentId: row.id, rejected: observations.length - valid.length }, 'Oracle observation failed its integrity or reference check and was ignored');
    return valid.sort((a, b) => sourceRank(a.source) - sourceRank(b.source))[0] ?? null;
  };

  let best = await load();
  if (!best && historicalOracleProvider) {
    try {
      const external = await historicalOracleProvider({ marketId: row.marketId, symbol: row.market.symbol, hlKey: row.market.hlKey, hourStart: row.hourStart });
      if (!external) {
        await recordPendingReason(row, 'NO_PROVIDER_VALUE');
      } else {
        const price = new Decimal(external.price);
        // Validate instrument, boundary, source time, value, provenance and tolerance before the reference can be used
        const problems: string[] = [];
        if (external.instrument !== row.market.hlKey && external.instrument !== row.market.symbol) problems.push('WRONG_INSTRUMENT');
        if (external.economicTime !== row.hourStart.getTime()) problems.push('WRONG_BOUNDARY');
        if (!Number.isFinite(external.sourceTime) || Math.abs(external.sourceTime - row.hourStart.getTime()) > ORACLE_REFERENCE_WINDOW_MS) problems.push('SOURCE_TIME_OUTSIDE_WINDOW');
        if (!price.isFinite() || price.lte(0)) problems.push('INVALID_PRICE');
        if (!external.source || !external.provenance || typeof external.provenance !== 'object') problems.push('MISSING_PROVENANCE');
        if (env.FUNDING_ORACLE_TOLERANCE_BPS != null && problems.length === 0) {
          const others = await prisma.fundingOracleObservation.findMany({ where: { marketId: row.marketId, economicTime: row.hourStart, NOT: { source: MANUAL_PROPOSAL_SOURCE } } });
          for (const o of others) {
            const apart = bpsApart(price, toD(o.oraclePrice));
            if (apart && apart.gt(env.FUNDING_ORACLE_TOLERANCE_BPS)) problems.push('OUTSIDE_APPROVED_TOLERANCE');
          }
        }
        if (problems.length > 0) {
          logger.error({ paymentId: row.id, symbol: row.market.symbol, hourStart: row.hourStart.toISOString(), problems }, 'External historical Oracle reference rejected');
          await recordPendingReason(row, `PROVIDER_REFERENCE_REJECTED:${problems.join(',')}`);
        } else {
          // Raw evidence is preserved; the observation identity is immutable (unique per market, boundary and source, createMany skips duplicates)
          await saveOracleObservations([
            {
              marketId: row.marketId,
              economicTime: row.hourStart,
              price,
              source: `EXTERNAL:${external.source}`,
              sourceTime: new Date(external.sourceTime),
              receivedAt: new Date(),
              provenance: { kind: 'PROVIDER', validatedAt: new Date().toISOString(), evidence: external.provenance },
            },
          ]);
          best = await load();
        }
      }
    } catch (err) {
      logger.warn({ err, paymentId: row.id }, 'Historical Oracle provider failed');
      await recordPendingReason(row, 'PROVIDER_ERROR');
    }
  } else if (!best) {
    await recordPendingReason(row, 'NO_VERIFIED_ORACLE_AND_NO_PROVIDER');
  }
  if (!best) return null;

  const price = toD(best.oraclePrice);
  const written = await prisma.$transaction(async (tx) => {
    await lockAccount(tx, row.accountId);
    const result = await tx.fundingPayment.updateMany({
      where: { id: row.id, oraclePrice: null, appliedAt: null },
      data: { oraclePrice: price.toFixed(), oracleSource: best!.source, oracleObservationId: best!.id },
    });
    return result.count > 0;
  });
  if (written) logger.info({ paymentId: row.id, source: best.source, hourStart: row.hourStart.toISOString() }, 'Funding Oracle hydrated from a durable observation');
  return price;
}

// ----------------------------- CL-01: boundary positions -----------------------------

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

type PositionAtBoundary = { size: Decimal; epoch: number } | 'FLAT' | 'UNRESOLVED';

// Quantity and epoch of ONE position at a past boundary.
//  * Not touched after the boundary: the stored values are the boundary values.
//  * Touched later: the append-only fill history is replayed in canonical order (createdAt, id). A fill at exactly the boundary counts as
//    BEFORE it. A fill without a position side, a replay that goes negative or a replay that does not end exactly at the current size
//    is NOT guessed: the position is unresolved. The epoch at the boundary = current epoch minus the number of opens-from-flat AFTER it.
async function positionAtBoundary(p: { accountId: string; marketId: string; side: 'LONG' | 'SHORT'; size: unknown; epoch: number; updatedAt: Date }, hourStart: Date): Promise<PositionAtBoundary> {
  if (p.updatedAt.getTime() <= hourStart.getTime()) return toD(p.size as never).gt(0) ? { size: toD(p.size as never), epoch: p.epoch } : 'FLAT';

  const fills = await prisma.fill.findMany({
    where: { accountId: p.accountId, marketId: p.marketId },
    select: { side: true, size: true, positionSide: true, createdAt: true },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
  });
  if (fills.some((f) => f.positionSide == null)) return 'UNRESOLVED';

  let qty = new Decimal(0);
  let qtyAtBoundary = new Decimal(0);
  let opensAfterBoundary = 0;
  for (const f of fills) {
    if (f.positionSide !== p.side) continue;
    const opening = (p.side === 'LONG' && f.side === 'BUY') || (p.side === 'SHORT' && f.side === 'SELL');
    const before = qty;
    qty = opening ? qty.plus(toD(f.size as never)) : qty.minus(toD(f.size as never));
    // A fill that closes more than the open quantity would be a reversal inside one fill: it cannot be split without a guess
    if (qty.lt(0)) return 'UNRESOLVED';
    if (f.createdAt.getTime() <= hourStart.getTime()) qtyAtBoundary = qty;
    else if (opening && before.isZero()) opensAfterBoundary++;
  }
  // The replay must reproduce the stored position exactly, otherwise the history is incomplete
  if (!qty.eq(toD(p.size as never))) return 'UNRESOLVED';
  const epoch = p.epoch - opensAfterBoundary;
  if (epoch < 1) return 'UNRESOLVED';
  return qtyAtBoundary.gt(0) ? { size: qtyAtBoundary, epoch } : 'FLAT';
}

// Position quantities at a PAST boundary: stored immutable facts first, otherwise rebuilt from the fill history (see positionAtBoundary).
async function reconstructBoundaryRows(hourStart: Date): Promise<{ rows: BoundaryRow[]; unresolved: number }> {
  const markets = await prisma.market.findMany({ where: { fundingSupported: true }, select: { id: true, symbol: true, hlKey: true } });
  const marketOf = new Map(markets.map((m) => [m.id, m]));

  const facts = await prisma.fundingBoundaryPosition.findMany({ where: { hourStart } });
  if (facts.length > 0) {
    const rows: BoundaryRow[] = [];
    for (const f of facts) {
      const m = marketOf.get(f.marketId);
      if (m) rows.push({ accountId: f.accountId, positionId: f.positionId, marketId: f.marketId, side: f.side, size: toD(f.size), epoch: f.epoch, symbol: m.symbol, hlKey: m.hlKey });
    }
    return { rows, unresolved: 0 };
  }

  const candidates = await prisma.position.findMany({
    where: { market: { fundingSupported: true }, OR: [{ size: { gt: 0 } }, { updatedAt: { gt: hourStart } }] },
    include: { market: { select: { symbol: true, hlKey: true } } },
  });
  const rows: BoundaryRow[] = [];
  let unresolved = 0;
  for (const p of candidates) {
    const base = { accountId: p.accountId, positionId: p.id, marketId: p.marketId, side: p.side, symbol: p.market.symbol, hlKey: p.market.hlKey };
    const at = await positionAtBoundary(p, hourStart);
    if (at === 'UNRESOLVED') {
      unresolved++;
      continue;
    }
    if (at !== 'FLAT') rows.push({ ...base, size: at.size, epoch: at.epoch });
  }
  return { rows, unresolved };
}

// Step 1: snapshot of the positions that are open at the boundary.
// LIVE (the call is made right at the boundary): the live positions and the live oracle price are the boundary values.
// RECONSTRUCTED (late call after a restart / outage): quantities come from the stored facts or the fill history and NO oracle price is guessed,
// the rows stay FUNDING_AWAITING_REFERENCE until a durable boundary reference exists. Every attempted hour is recorded in FundingBoundary
// (also hours without positions, which is the explicit zero-position evidence). An hour is only COMPLETE when every position was resolved.
export async function captureFundingBoundary(hourStart: Date, nowMs = Date.now()): Promise<number> {
  if (hourStart.getTime() > nowMs) return 0;
  const delayMs = nowMs - hourStart.getTime();
  const live = delayMs <= LIVE_CAPTURE_MAX_DELAY_MS;

  let rows: BoundaryRow[];
  let unresolved = 0;
  const oracleBySymbol = new Map<string, Decimal>();
  const observations: Parameters<typeof saveOracleObservations>[0] = [];

  if (live) {
    const positions = await prisma.position.findMany({
      where: { size: { gt: 0 }, market: { fundingSupported: true } },
      include: { market: { select: { symbol: true, hlKey: true } } },
    });
    rows = positions.map((p) => ({ accountId: p.accountId, positionId: p.id, marketId: p.marketId, side: p.side, size: toD(p.size), epoch: p.epoch, symbol: p.market.symbol, hlKey: p.market.hlKey }));

    // Oracle price: the live feed, or one REST call when the feed has no fresh value. A REST value counts only when the request was SENT
    // inside the live window, otherwise it is not a boundary value.
    const fundedMarkets = await prisma.market.findMany({ where: { fundingSupported: true }, select: { id: true, symbol: true, hlKey: true } });
    for (const m of fundedMarkets) {
      const mark = priceFeed.isMarkFresh(m.symbol) ? priceFeed.getMark(m.symbol) : undefined;
      if (!mark) continue;
      oracleBySymbol.set(m.symbol, mark.oracle);
      // CL-02: every verified boundary Oracle is stored durably, also for markets without a position (a later hydration needs it)
      observations.push({
        marketId: m.id,
        economicTime: hourStart,
        price: mark.oracle,
        source: mark.source === 'REST' ? 'REST_CTX' : 'WS_MARK',
        sourceTime: null,
        receivedAt: new Date(mark.receivedAt),
        provenance: { timeBasis: mark.timeBasis ?? null, offsetFromBoundaryMs: mark.receivedAt - hourStart.getTime(), captureDelayMs: delayMs },
      });
    }
    const missing = rows.filter((p) => !oracleBySymbol.has(p.symbol));
    if (missing.length > 0) {
      try {
        const { ctxs, requestedAt } = await fetchMetaAndAssetCtxs();
        if (requestedAt - hourStart.getTime() <= LIVE_CAPTURE_MAX_DELAY_MS * 2) {
          for (const p of missing) {
            const ctx = ctxs.get(p.hlKey);
            if (!ctx) continue;
            const price = new Decimal(ctx.oraclePx);
            oracleBySymbol.set(p.symbol, price);
            observations.push({
              marketId: p.marketId,
              economicTime: hourStart,
              price,
              source: 'REST_CTX',
              sourceTime: null,
              receivedAt: new Date(requestedAt),
              provenance: { requestSentAt: new Date(requestedAt).toISOString(), offsetFromBoundaryMs: requestedAt - hourStart.getTime() },
            });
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
    logger.warn({ hourStart: hourStart.toISOString(), delayMs, rows: rows.length, unresolved }, 'Funding boundary captured late: quantities rebuilt from facts / fills, oracle price NOT guessed');
  }

  // Observations first: they are evidence of their own and independent of the payment rows
  await saveOracleObservations(observations).catch((err) => logger.error({ err, hourStart: hourStart.toISOString() }, 'Could not store Oracle observations'));

  // Payments, immutable position facts and the boundary record are written in ONE transaction
  const created = await prisma.$transaction(async (tx) => {
    let count = 0;
    if (rows.length > 0) {
      const result = await tx.fundingPayment.createMany({
        data: rows.map((p) => {
          const oracle = oracleBySymbol.get(p.symbol);
          const observed = oracle ? observations.find((o) => o.marketId === p.marketId) : undefined;
          return {
            accountId: p.accountId,
            positionId: p.positionId,
            marketId: p.marketId,
            hourStart,
            side: p.side,
            size: p.size.toFixed(),
            epoch: p.epoch,
            oraclePrice: oracle?.toFixed() ?? null,
            oracleSource: oracle ? (observed?.source ?? 'WS_MARK') : null,
          };
        }),
        skipDuplicates: true,
      });
      count = result.count;
    }
    if (unresolved === 0) {
      // Immutable facts (never updated afterwards)
      if (rows.length > 0) {
        await tx.fundingBoundaryPosition.createMany({
          data: rows.map((p) => ({ hourStart, accountId: p.accountId, positionId: p.positionId, marketId: p.marketId, side: p.side, size: p.size.toFixed(), epoch: p.epoch, source: live ? 'LIVE' : 'RECONSTRUCTED' })),
          skipDuplicates: true,
        });
      }
      await tx.fundingBoundary.createMany({ data: [{ hourStart, mode: live ? 'LIVE' : 'RECONSTRUCTED', positions: rows.length, captureComplete: true, unresolved: 0 }], skipDuplicates: true });
      // An earlier incomplete attempt of the same hour becomes complete now (a complete row is never touched)
      await tx.fundingBoundary.updateMany({ where: { hourStart, captureComplete: false }, data: { captureComplete: true, unresolved: 0, positions: rows.length, mode: live ? 'LIVE' : 'RECONSTRUCTED' } });
    } else {
      await tx.fundingBoundary.createMany({ data: [{ hourStart, mode: 'RECONSTRUCTED', positions: rows.length, captureComplete: false, unresolved }], skipDuplicates: true });
      await tx.fundingBoundary.updateMany({ where: { hourStart, captureComplete: false }, data: { unresolved, positions: rows.length } });
    }
    return count;
  });

  if (unresolved > 0) {
    logger.error({ hourStart: hourStart.toISOString(), unresolved }, 'FUNDING BOUNDARY INCOMPLETE: positions that cannot be proven stay unresolved and are retried by the next replay');
  }
  logger.info({ hourStart: hourStart.toISOString(), created, mode: live ? 'LIVE' : 'RECONSTRUCTED', complete: unresolved === 0 }, 'Funding boundary captured');
  return created;
}

// ----------------------------- CL-03: gap tracking -----------------------------

// First hour that gap tracking must cover: the approved migration baseline, else the oldest boundary / payment that exists.
async function fundingBaseline(nowMs: number): Promise<Date> {
  if (env.FUNDING_MIGRATION_BASELINE) {
    const parsed = Date.parse(env.FUNDING_MIGRATION_BASELINE);
    if (Number.isFinite(parsed)) return hourStartOf(parsed);
    logger.error({ value: env.FUNDING_MIGRATION_BASELINE }, 'FUNDING_MIGRATION_BASELINE is not a valid date, it is ignored');
  }
  const [firstBoundary, firstPayment] = await Promise.all([
    prisma.fundingBoundary.findFirst({ orderBy: { hourStart: 'asc' }, select: { hourStart: true } }),
    prisma.fundingPayment.findFirst({ orderBy: { hourStart: 'asc' }, select: { hourStart: true } }),
  ]);
  const candidates = [firstBoundary?.hourStart.getTime(), firstPayment?.hourStart.getTime()].filter((v): v is number => v != null);
  return candidates.length > 0 ? new Date(Math.min(...candidates)) : hourStartOf(nowMs);
}

// First hour that is not yet inside the contiguous settled watermark.
async function scanStartMs(nowMs: number): Promise<number> {
  const mark = await prisma.fundingWatermark.findUnique({ where: { id: WATERMARK_ID } });
  return mark ? mark.settledThrough.getTime() + HOUR_MS : (await fundingBaseline(nowMs)).getTime();
}

// Hours between the watermark and the current hour that have no COMPLETE boundary record (oldest first).
async function missingBoundaryHours(nowMs: number, limit = Number.POSITIVE_INFINITY): Promise<number[]> {
  const currentHour = hourStartOf(nowMs).getTime();
  const startMs = await scanStartMs(nowMs);
  if (startMs > currentHour) return [];
  const complete = new Set(
    (await prisma.fundingBoundary.findMany({ where: { hourStart: { gte: new Date(startMs), lte: new Date(currentHour) }, captureComplete: true }, select: { hourStart: true } })).map((r) => r.hourStart.getTime()),
  );
  const missing: number[] = [];
  for (let h = startMs; h <= currentHour && missing.length < limit; h += HOUR_MS) if (!complete.has(h)) missing.push(h);
  return missing;
}

// Finds every UTC hour boundary that was never captured completely (server down, deploy over the boundary, failed job, a missing hour
// BETWEEN two recorded hours, an outage longer than 72 hours) and captures it oldest first. The scan starts at the contiguous settled
// watermark, so no hour is skipped just because a newer hour exists. At most MAX_REPLAY_HOURS hours are captured per run (a batch size);
// the next run continues with the next oldest gap. Safe to run any time and on several instances: payments are unique per position and hour.
export async function replayMissedFundingBoundaries(nowMs = Date.now()): Promise<number> {
  const gaps = await missingBoundaryHours(nowMs, MAX_REPLAY_HOURS);
  let replayed = 0;
  for (const h of gaps) {
    await captureFundingBoundary(new Date(h), nowMs);
    replayed++;
  }
  if (replayed > 0) logger.info({ replayed, oldest: new Date(gaps[0]).toISOString() }, 'Missed funding boundaries replayed');
  await advanceFundingWatermark(nowMs);
  return replayed;
}

// Advances the contiguous settled watermark. An hour joins it only when capture, reference (oracle + rate) and settlement are all complete.
// The running hour can not be settled yet. Risk evaluation of confirmed liabilities happens in applyPendingFunding before the booking step,
// so a booked hour has been evaluated. Returns the new watermark (null = unchanged).
export async function advanceFundingWatermark(nowMs = Date.now()): Promise<Date | null> {
  const lastSettleable = hourStartOf(nowMs).getTime() - HOUR_MS;
  let h = await scanStartMs(nowMs);
  let advanced: number | null = null;
  for (let steps = 0; h <= lastSettleable && steps < MAX_WATERMARK_STEPS; steps++, h += HOUR_MS) {
    const hour = new Date(h);
    const boundary = await prisma.fundingBoundary.findUnique({ where: { hourStart: hour } });
    if (!boundary || !boundary.captureComplete) break;
    const [unbooked, withoutReference] = await Promise.all([
      prisma.fundingPayment.count({ where: { hourStart: hour, appliedAt: null } }),
      prisma.fundingPayment.count({ where: { hourStart: hour, appliedAt: null, OR: [{ oraclePrice: null }, { rate: null }] } }),
    ]);
    if (unbooked > 0) {
      await prisma.fundingBoundary.updateMany({ where: { hourStart: hour }, data: { referenceComplete: withoutReference === 0, settlementComplete: false } });
      break;
    }
    await prisma.fundingBoundary.updateMany({ where: { hourStart: hour }, data: { referenceComplete: true, settlementComplete: true, riskEvaluated: true, completedAt: new Date() } });
    advanced = h;
  }
  if (advanced == null) return null;
  const settledThrough = new Date(advanced);
  await prisma.fundingWatermark.upsert({ where: { id: WATERMARK_ID }, create: { id: WATERMARK_ID, settledThrough }, update: { settledThrough } });
  return settledThrough;
}

// Funding rows that still wait for an authoritative rate or oracle price (for admin screens and alerts). Nothing is guessed for them.
export async function fundingAwaitingReference(limit = 100) {
  return prisma.fundingPayment.findMany({
    where: { appliedAt: null, OR: [{ rate: null }, { oraclePrice: null }] },
    orderBy: { hourStart: 'asc' },
    take: limit,
    select: { id: true, accountId: true, marketId: true, hourStart: true, rate: true, oraclePrice: true, referenceAttempts: true, nextAttemptAt: true },
  }).then((rows) =>
    rows.map((r) => ({ ...r, pendingReason: r.rate == null && r.oraclePrice == null ? 'RATE_AND_ORACLE_MISSING' : r.rate == null ? 'RATE_MISSING' : 'ORACLE_MISSING' })),
  );
}

// CL-03: alert inputs: size of the unresolved backlog and the age of its oldest hour.
export async function fundingBacklogStatus(nowMs = Date.now()) {
  const where = { appliedAt: null, OR: [{ rate: null }, { oraclePrice: null }] };
  const [size, oldest] = await Promise.all([
    prisma.fundingPayment.count({ where }),
    prisma.fundingPayment.findFirst({ where, orderBy: { hourStart: 'asc' }, select: { hourStart: true } }),
  ]);
  return { size, oldestHour: oldest?.hourStart ?? null, oldestAgeMs: oldest ? nowMs - oldest.hourStart.getTime() : null };
}

// RK-03: funding part of the start-up recovery gate. Ready only when no hour is missing or incomplete, no confirmed liability waits to be booked
// and no unresolved rate / Oracle backlog exists that is not yet isolated by the account level gate. Unresolved rows older than
// ACCOUNT_FUNDING_GATE_AFTER_MS restrict their own account (accountRecoveryGate: no new exposure, no payout); younger unresolved rows are still inside the
// normal rate publication window, so recovery waits for them. A pending obligation is never cleared to reach READY.
export async function verifyFundingRecovery(nowMs = Date.now()) {
  const [missing, incomplete, confirmedUnbooked, backlog, ungatedUnresolved] = await Promise.all([
    missingBoundaryHours(nowMs),
    prisma.fundingBoundary.count({ where: { captureComplete: false } }),
    prisma.fundingPayment.count({ where: { appliedAt: null, rate: { not: null }, amount: { not: null }, hourStart: { lte: new Date(nowMs - 5_000) } } }),
    fundingBacklogStatus(nowMs),
    prisma.fundingPayment.count({ where: { appliedAt: null, OR: [{ rate: null }, { oraclePrice: null }], hourStart: { gt: new Date(nowMs - ACCOUNT_FUNDING_GATE_AFTER_MS) } } }),
  ]);
  const backlogIsolated = ungatedUnresolved === 0;
  return {
    ok: missing.length === 0 && incomplete === 0 && confirmedUnbooked === 0 && backlogIsolated,
    missingHours: missing.length,
    incompleteHours: incomplete,
    confirmedUnbooked,
    unresolvedBacklog: backlog.size,
    unresolvedWithoutAccountGate: ungatedUnresolved,
    backlog,
  };
}

// ----------------------------- CL-02: manual evidence workflow (dual approval) -----------------------------
// Used only when no verified Oracle exists and no approved provider can supply one. A proposal carries independently verifiable evidence;
// a DIFFERENT administrator must approve it. Only the approval creates a usable observation (source EXTERNAL:MANUAL_DUAL_APPROVED), which the normal
// hydration then applies once under the account lock. A guessed or current price is never accepted: the market-hour must have an unresolved row.
export async function proposeManualOracleReference(input: { marketId: string; hourStart: Date; price: string; evidenceNote: string; evidenceUrl?: string; evidenceSha256?: string; proposedBy: string }) {
  const price = new Decimal(input.price);
  if (!price.isFinite() || price.lte(0)) throw new Error('INVALID_PRICE');
  if (input.hourStart.getTime() % HOUR_MS !== 0 || input.hourStart.getTime() > Date.now() - HOUR_MS) throw new Error('INVALID_BOUNDARY');
  if (input.evidenceNote.trim().length < 10 || (!input.evidenceUrl && !input.evidenceSha256)) throw new Error('EVIDENCE_REQUIRED');
  const pending = await prisma.fundingPayment.count({ where: { marketId: input.marketId, hourStart: input.hourStart, appliedAt: null, oraclePrice: null } });
  if (pending === 0) throw new Error('NOTHING_PENDING_FOR_THIS_MARKET_HOUR');

  const receivedAt = new Date();
  await prisma.fundingOracleObservation.createMany({
    data: [
      {
        marketId: input.marketId,
        economicTime: input.hourStart,
        oraclePrice: price.toFixed(),
        source: MANUAL_PROPOSAL_SOURCE,
        sourceTime: null,
        receivedAt,
        provenance: { kind: 'MANUAL_PROPOSAL', status: 'PROPOSED', proposedBy: input.proposedBy, evidenceNote: input.evidenceNote, evidenceUrl: input.evidenceUrl ?? null, evidenceSha256: input.evidenceSha256 ?? null } as never,
        integrityHash: oracleHash(input.marketId, input.hourStart, price, MANUAL_PROPOSAL_SOURCE, receivedAt),
      },
    ],
    skipDuplicates: true,
  });
  const proposal = await prisma.fundingOracleObservation.findFirstOrThrow({ where: { marketId: input.marketId, economicTime: input.hourStart, source: MANUAL_PROPOSAL_SOURCE } });
  await audit({ actorId: input.proposedBy, action: 'funding.oracle_manual_proposed', entity: 'FundingOracleObservation', entityId: proposal.id, metadata: { marketId: input.marketId, hourStart: input.hourStart.toISOString(), price: price.toFixed(), evidenceUrl: input.evidenceUrl ?? null, evidenceSha256: input.evidenceSha256 ?? null } });
  return proposal;
}

export async function approveManualOracleReference(proposalId: string, approvedBy: string) {
  const proposal = await prisma.fundingOracleObservation.findUnique({ where: { id: proposalId } });
  if (!proposal || proposal.source !== MANUAL_PROPOSAL_SOURCE) throw new Error('PROPOSAL_NOT_FOUND');
  const evidence = (proposal.provenance ?? {}) as Record<string, unknown>;
  if (evidence.status !== 'PROPOSED') throw new Error('PROPOSAL_NOT_OPEN');
  // Dual approval: the approver must be a different person than the proposer
  if (evidence.proposedBy === approvedBy) throw new Error('DUAL_APPROVAL_REQUIRES_A_DIFFERENT_ADMIN');
  const price = toD(proposal.oraclePrice);
  if (proposal.integrityHash !== oracleHash(proposal.marketId, proposal.economicTime, price, proposal.source, proposal.receivedAt)) throw new Error('PROPOSAL_INTEGRITY_FAILED');

  const approvedAt = new Date();
  await prisma.$transaction(async (tx) => {
    await tx.fundingOracleObservation.createMany({
      data: [
        {
          marketId: proposal.marketId,
          economicTime: proposal.economicTime,
          oraclePrice: price.toFixed(),
          source: MANUAL_APPROVED_SOURCE,
          sourceTime: proposal.economicTime,
          receivedAt: approvedAt,
          provenance: { kind: 'MANUAL_DUAL_APPROVED', proposalId, proposedBy: evidence.proposedBy, approvedBy, evidenceNote: evidence.evidenceNote, evidenceUrl: evidence.evidenceUrl ?? null, evidenceSha256: evidence.evidenceSha256 ?? null } as never,
          integrityHash: oracleHash(proposal.marketId, proposal.economicTime, price, MANUAL_APPROVED_SOURCE, approvedAt),
        },
      ],
      skipDuplicates: true,
    });
    await tx.fundingOracleObservation.update({ where: { id: proposalId }, data: { provenance: { ...evidence, status: 'APPROVED', approvedBy, approvedAt: approvedAt.toISOString() } as never } });
    await audit({ actorId: approvedBy, action: 'funding.oracle_manual_approved', entity: 'FundingOracleObservation', entityId: proposalId, metadata: { marketId: proposal.marketId, hourStart: proposal.economicTime.toISOString(), price: price.toFixed(), proposedBy: String(evidence.proposedBy ?? '') } }, tx);
  });
  // The pending rows of this market-hour take the approved value in the next funding-apply run (hydrateOracle, once, under the account lock)
  return { proposalId, status: 'APPROVED' as const };
}

export async function listManualOracleProposals(limit = 50) {
  return prisma.fundingOracleObservation.findMany({ where: { source: MANUAL_PROPOSAL_SOURCE }, orderBy: { createdAt: 'desc' }, take: limit });
}

// ----------------------------- rates and settlement -----------------------------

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

// A row without its reference is retried later with exponential backoff, so it does not occupy the front of the queue (fair scheduling).
async function scheduleRetry(rowId: string, attempts: number, nowMs: number) {
  const delay = Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** Math.min(attempts, 12));
  await prisma.fundingPayment.updateMany({ where: { id: rowId, appliedAt: null }, data: { referenceAttempts: { increment: 1 }, nextAttemptAt: new Date(nowMs + delay) } });
}

// Step 2 + 3: confirm every pending funding row whose rate and oracle price are known, evaluate the risk rules on the confirmed
// liabilities, then book the cash flow. Rows that stay unbooked (crash between the steps) are booked by the next run.
export async function applyPendingFunding(now = Date.now()): Promise<number> {
  // Give Hyperliquid a few seconds to publish the rate of the hour that just ended
  const cutoff = new Date(now - 5_000);
  const rates = new Map<string, Decimal | null>();
  const confirmedAccounts = new Set<string>();

  // CL-03: pages of the oldest ELIGIBLE rows. A row that has no reference leaves the query (backoff), a confirmed row leaves it (rate set),
  // so the loop always moves on to later rows instead of re-reading the same first 500.
  for (let page = 0; page < MAX_PENDING_PAGES; page++) {
    const pending = await prisma.fundingPayment.findMany({
      where: { appliedAt: null, rate: null, hourStart: { lte: cutoff }, OR: [{ nextAttemptAt: null }, { nextAttemptAt: { lte: new Date(now) } }] },
      include: { market: { select: { id: true, hlKey: true, symbol: true } } },
      orderBy: [{ hourStart: 'asc' }, { id: 'asc' }],
      take: PENDING_PAGE_SIZE,
    });
    if (pending.length === 0) break;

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

      // CL-02: a missing Oracle is hydrated from durable boundary evidence only (never from the present Oracle)
      let oracle = row.oraclePrice ? toD(row.oraclePrice) : null;
      if (!oracle) oracle = await hydrateOracle(row).catch((err) => (logger.warn({ err, paymentId: row.id }, 'Oracle hydration failed'), null));

      if (!rate || !oracle) {
        // FUNDING_AWAITING_REFERENCE: nothing is charged and nothing is guessed
        if (now - row.hourStart.getTime() > PENDING_ALERT_MS) {
          logger.error({ paymentId: row.id, symbol: row.market.symbol, hourStart: row.hourStart, hasRate: !!rate, hasOracle: !!oracle, attempts: row.referenceAttempts, status: 'FUNDING_AWAITING_REFERENCE' }, 'FUNDING STILL PENDING, needs review');
        }
        await scheduleRetry(row.id, row.referenceAttempts, now);
        continue;
      }

      // Step 2: confirm (rate + amount stored, appliedAt stays null). A negative amount is now a due-but-unbooked liability.
      const confirmed = await prisma.$transaction(async (tx) => {
        await lockAccount(tx, row.accountId);
        const fresh = await tx.fundingPayment.findUnique({ where: { id: row.id } });
        // The amount uses the values stored on the row (quantity, side and Oracle are immutable evidence)
        if (!fresh || fresh.appliedAt || fresh.rate || !fresh.oraclePrice) return false;
        const amount = roundLedger(fundingCashflow(fresh.side, toD(fresh.size), toD(fresh.oraclePrice), rate));
        await tx.fundingPayment.update({ where: { id: row.id }, data: { rate: rate.toFixed(), amount: amount.toFixed() } });
        return true;
      });
      if (confirmed) confirmedAccounts.add(row.accountId);
    }
    if (pending.length < PENDING_PAGE_SIZE) break;
  }

  // The committed funding event is evaluated immediately: a funding debit can cross the daily / static floor on its own
  for (const accountId of confirmedAccounts) {
    await evaluateAccount(accountId).catch((err) => logger.error({ err, accountId }, 'Risk check after funding confirmation failed'));
  }

  // Step 3: book every confirmed, unbooked row (also the ones of an earlier interrupted run)
  let applied = 0;
  const booked = new Set<string>();
  for (let page = 0; page < MAX_PENDING_PAGES; page++) {
    const toBook = await prisma.fundingPayment.findMany({
      where: { appliedAt: null, rate: { not: null }, amount: { not: null }, hourStart: { lte: cutoff } },
      include: { market: { select: { symbol: true } } },
      orderBy: [{ hourStart: 'asc' }, { id: 'asc' }],
      take: PENDING_PAGE_SIZE,
    });
    if (toBook.length === 0) break;
    let bookedInPage = 0;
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
        bookedInPage++;
        booked.add(row.accountId);
      }
    }
    // No progress in a whole page = something blocks these rows, do not spin on them
    if (bookedInPage === 0 || toBook.length < PENDING_PAGE_SIZE) break;
  }
  for (const accountId of booked) tradingEvents.accountChanged(accountId, 'fill');
  if (applied > 0) logger.info({ applied }, 'Funding applied');

  // CL-03: the contiguous watermark moves on, the backlog is reported (oldest unresolved hour and backlog size)
  await advanceFundingWatermark(now).catch((err) => logger.error({ err }, 'Funding watermark update failed'));
  const backlog = await fundingBacklogStatus(now).catch(() => null);
  if (backlog && backlog.size > 0 && backlog.oldestAgeMs != null && backlog.oldestAgeMs > PENDING_ALERT_MS) {
    logger.error({ backlogSize: backlog.size, oldestHour: backlog.oldestHour, oldestAgeMs: backlog.oldestAgeMs }, 'FUNDING BACKLOG: unresolved funding hours need review');
  }
  return applied;
}