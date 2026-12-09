import { randomUUID } from 'crypto';
import { readinessLeaseRenewMs, readinessLeaseTtlMs } from '../../config/env';
import { logger } from '../../config/logger';
import { prisma, type Tx } from '../../config/prisma';

// =====================================================================
// RK-03: durable, FAIL-CLOSED trading readiness, separate from liveness.
//   RECOVERING = start-up recovery (missed funding hours, midnight reset, forced closes) is running or has not been proven yet
//   READY      = every required recovery check succeeded AND a READY record was durably committed (recovery generation, owner lease, expiry)
//   DEGRADED   = a recovery check or the durable write failed (DB error, funding failure, missing market reference, lease lost), recovery retries with backoff
// Rules:
//   * EVERY instance starts RECOVERING. A missing, stale, expired, unreadable or failed-to-write durable record never means READY.
//   * READY is published locally only AFTER the durable commit succeeded. A downgrade is applied in memory FIRST (fail closed) and persisted afterwards.
//   * The owner instance renews its lease; when the renewal fails or the lease expires the instance leaves READY and recovery runs again.
//   * Orders and payouts also check the durable record INSIDE their own transaction (durableReadinessVerdict), not only this cached flag.
// Liveness (/health) stays up in every state. Read-only routes, cancellation and risk-reducing orders stay available while trading is gated.
// =====================================================================

export type ReadinessState = 'RECOVERING' | 'READY' | 'DEGRADED';

export const INSTANCE_ID = randomUUID();

const TRADING_ID = 'trading';
const LEASE_TTL_MS = readinessLeaseTtlMs;
const LEASE_RENEW_MS = readinessLeaseRenewMs;
// Unresolved funding older than this gates the affected account (the first minutes after a boundary are the normal rate publication window)
export const ACCOUNT_FUNDING_GATE_AFTER_MS = 15 * 60_000;

const isTest = (): boolean => !!process.env.VITEST;

// Unit tests import the order engine without starting the server: they run as READY. The real server always starts as RECOVERING.
let state: ReadinessState = isTest() ? 'READY' : 'RECOVERING';
let reason: string | null = isTest() ? null : 'STARTUP';
let since = Date.now();
let generation = 0;
// Local proof window: the cached READY flag is only honoured while this moment has not passed (own lease, or the last durable READY seen by a follower)
let validUntil = isTest() ? Number.POSITIVE_INFINITY : 0;
// true = this instance wrote the durable READY record and renews its lease
let ownsLease = false;
// An instance that does not own the lease follows the durable record written by the instance that does
let followDurable = false;
let watcher: NodeJS.Timeout | null = null;
let leaseTimer: NodeJS.Timeout | null = null;
let lostHandler: (() => void) | null = null;

export const isTradingReady = (): boolean => {
  if (isTest()) return state === 'READY';
  if (state !== 'READY') return false;
  if (Date.now() >= validUntil) {
    // The proof window ended without a renewal: fail closed
    degradeLocal('READINESS_LEASE_EXPIRED');
    return false;
  }
  return true;
};

export function readinessSnapshot() {
  return {
    state,
    reason,
    sinceMs: Date.now() - since,
    instanceId: INSTANCE_ID,
    followsDurableState: followDurable,
    ownsLease,
    generation,
    leaseValidForMs: Number.isFinite(validUntil) ? Math.max(0, validUntil - Date.now()) : null,
  };
}

// Called when a READY instance falls out of READY (lease lost / expired / durable record gone). The jobs module re-runs the recovery from it.
export function setReadinessLostHandler(handler: (() => void) | null) {
  lostHandler = handler;
}

function logChange(next: ReadinessState, why: string | null) {
  if (state !== next || reason !== why) {
    logger[next === 'READY' ? 'info' : 'warn']({ from: state, to: next, reason: why }, 'Trading readiness changed');
    since = Date.now();
  }
}

function notifyLost() {
  if (!lostHandler) return;
  try {
    lostHandler();
  } catch (err) {
    logger.error({ err }, 'Readiness lost handler failed');
  }
}

// Immediate local downgrade (memory only). Never blocks on the database.
function degradeLocal(why: string, next: ReadinessState = 'DEGRADED') {
  const wasReady = state === 'READY';
  logChange(next, why);
  state = next;
  reason = why;
  validUntil = 0;
  if (leaseTimer) clearInterval(leaseTimer);
  leaseTimer = null;
  ownsLease = false;
  if (wasReady) notifyLost();
}

type RowShape = { state: string; reason: string | null; instanceId: string | null; details: unknown; updatedAt: Date };
const detailsOf = (row: { details: unknown } | null): Record<string, unknown> => (row && row.details && typeof row.details === 'object' ? (row.details as Record<string, unknown>) : {});
const leaseExpiryOf = (row: { details: unknown } | null): number => {
  const v = Number(detailsOf(row).leaseExpiresAt);
  return Number.isFinite(v) ? v : 0;
};
const generationOf = (row: { details: unknown } | null): number => {
  const v = Number(detailsOf(row).generation);
  return Number.isFinite(v) && v > 0 ? Math.floor(v) : 0;
};
// A durable READY record that proves readiness right now: state READY, a generation, an owner and an unexpired lease
const isProvenReady = (row: RowShape | null, now = Date.now()): boolean => !!row && row.state === 'READY' && generationOf(row) > 0 && !!row.instanceId && leaseExpiryOf(row) > now;

async function lockTradingRow(tx: Tx): Promise<RowShape | null> {
  const rows = await tx.$queryRaw<RowShape[]>`SELECT state, reason, "instanceId", details, "updatedAt" FROM "SystemReadiness" WHERE id = ${TRADING_ID} FOR UPDATE`;
  return rows[0] ?? null;
}

// Moves the state.
//  * RECOVERING / DEGRADED: applied in memory first (fail closed), then persisted. A durable write failure is logged and retried by the caller's loop.
//  * READY: the durable READY record (generation, owner lease, expiry) is committed FIRST. Only a successful commit publishes READY locally.
//    When another instance already holds a valid READY lease this instance joins it (follows the durable record). A failed write leaves the
//    instance DEGRADED (READINESS_PERSIST_FAILED) and returns false so the caller retries.
// Returns true when the requested state is in effect.
export async function setReadiness(next: ReadinessState, why: string | null = null, details?: Record<string, unknown>): Promise<boolean> {
  if (next !== 'READY') {
    const wasReady = state === 'READY';
    logChange(next, why);
    state = next;
    reason = why;
    validUntil = 0;
    if (leaseTimer) clearInterval(leaseTimer);
    leaseTimer = null;
    const owned = ownsLease;
    ownsLease = false;
    try {
      await prisma.$transaction(async (tx: Tx) => {
        const row = await lockTradingRow(tx);
        // Another instance that holds a valid lease keeps the deployment READY: a local failure never downgrades it
        if (row && row.instanceId !== INSTANCE_ID && isProvenReady(row)) return;
        const payload = { ...(details ?? {}), generation: generationOf(row), leaseExpiresAt: 0 };
        if (row) await tx.systemReadiness.update({ where: { id: TRADING_ID }, data: { state: next, reason: why, instanceId: INSTANCE_ID, details: payload as never } });
        else await tx.systemReadiness.create({ data: { id: TRADING_ID, state: next, reason: why, instanceId: INSTANCE_ID, details: payload as never } });
      });
    } catch (err) {
      logger.error({ err, state: next }, 'Could not persist the readiness state (the instance stays gated)');
    }
    // A READY instance (or a lease owner) that falls to DEGRADED must trigger a new recovery run
    if ((wasReady || owned) && next === 'DEGRADED') notifyLost();
    return true;
  }

  // next === 'READY': durable commit first
  try {
    const outcome = await prisma.$transaction(async (tx: Tx) => {
      const row = await lockTradingRow(tx);
      const now = Date.now();
      // Another healthy owner exists: join it, never overwrite its lease
      if (row && row.instanceId !== INSTANCE_ID && isProvenReady(row, now)) return { mode: 'FOLLOW' as const, gen: generationOf(row), expiresAt: leaseExpiryOf(row) };
      const mine = !!row && row.instanceId === INSTANCE_ID && isProvenReady(row, now);
      const gen = mine ? generationOf(row) : generationOf(row) + 1;
      const expiresAt = now + LEASE_TTL_MS;
      const payload = { ...(details ?? {}), generation: gen, leaseExpiresAt: expiresAt, ownerInstanceId: INSTANCE_ID, readyAt: new Date(now).toISOString() };
      if (row) await tx.systemReadiness.update({ where: { id: TRADING_ID }, data: { state: 'READY', reason: null, instanceId: INSTANCE_ID, details: payload as never } });
      else await tx.systemReadiness.create({ data: { id: TRADING_ID, state: 'READY', reason: null, instanceId: INSTANCE_ID, details: payload as never } });
      return { mode: 'OWNER' as const, gen, expiresAt };
    });

    // Committed: only now READY becomes visible locally
    logChange('READY', null);
    state = 'READY';
    reason = null;
    generation = outcome.gen;
    if (outcome.mode === 'OWNER') {
      ownsLease = true;
      validUntil = outcome.expiresAt;
      startLeaseRenewal(details);
    } else {
      ownsLease = false;
      validUntil = Math.min(outcome.expiresAt, Date.now() + LEASE_TTL_MS);
      startDurableWatcher();
    }
    return true;
  } catch (err) {
    logger.error({ err }, 'Could not persist the READY record, trading stays gated');
    state = 'DEGRADED';
    reason = 'READINESS_PERSIST_FAILED';
    validUntil = 0;
    ownsLease = false;
    return false;
  }
}

// The owner renews its lease. A renewal that fails or finds a different owner ends READY at once (or when the old lease runs out, whichever is first).
function startLeaseRenewal(details?: Record<string, unknown>) {
  if (leaseTimer) clearInterval(leaseTimer);
  leaseTimer = setInterval(() => {
    void (async () => {
      const now = Date.now();
      const expiresAt = now + LEASE_TTL_MS;
      try {
        const result = await prisma.systemReadiness.updateMany({
          where: { id: TRADING_ID, instanceId: INSTANCE_ID, state: 'READY' },
          data: { details: { ...(details ?? {}), generation, leaseExpiresAt: expiresAt, ownerInstanceId: INSTANCE_ID, renewedAt: new Date(now).toISOString() } as never },
        });
        if (result.count === 0) {
          degradeLocal('READINESS_LEASE_LOST');
          return;
        }
        validUntil = expiresAt;
      } catch (err) {
        logger.error({ err }, 'Readiness lease renewal failed');
        // Keep READY only until the last proven lease runs out
        if (Date.now() >= validUntil) degradeLocal('READINESS_LEASE_EXPIRED');
      }
    })();
  }, LEASE_RENEW_MS);
}

// Written by the instance that finished a recovery run. Other instances waiting on the lock use it as proof of a completed recovery.
export async function recordRecoveryCompleted(details: Record<string, unknown>): Promise<void> {
  await prisma.systemReadiness.upsert({
    where: { id: 'recovery' },
    create: { id: 'recovery', state: 'READY', instanceId: INSTANCE_ID, details: details as never },
    update: { state: 'READY', reason: null, instanceId: INSTANCE_ID, details: details as never },
  });
}

// True when a recovery run FINISHED (by any instance) after the given time.
export async function recoveryCompletedSince(sinceMs: number): Promise<boolean> {
  const row = await prisma.systemReadiness.findUnique({ where: { id: 'recovery' } });
  return !!row && row.state === 'READY' && row.updatedAt.getTime() >= sinceMs;
}

// AUTHORITATIVE check, used inside the transaction of an order or a payout (not only the cached flag): the durable record must say READY,
// carry a generation and an owner, and its lease must not be expired. A missing, unreadable, stale or expired record denies.
export async function durableReadinessVerdict(db: Pick<Tx, 'systemReadiness'> = prisma): Promise<{ ok: boolean; reason: string | null }> {
  if (isTest()) return { ok: true, reason: null };
  try {
    const row = await db.systemReadiness.findUnique({ where: { id: TRADING_ID } });
    if (!row) return { ok: false, reason: 'READINESS_RECORD_MISSING' };
    if (row.state !== 'READY') return { ok: false, reason: `READINESS_${row.state}` };
    if (generationOf(row) === 0 || !row.instanceId) return { ok: false, reason: 'READINESS_GENERATION_MISSING' };
    if (leaseExpiryOf(row) <= Date.now()) return { ok: false, reason: 'READINESS_LEASE_EXPIRED' };
    return { ok: true, reason: null };
  } catch (err) {
    logger.error({ err }, 'Durable readiness could not be read');
    return { ok: false, reason: 'READINESS_STATE_UNREADABLE' };
  }
}

// Account level restriction: an account with unresolved funding (no official rate or no verified Oracle for an hour that ended more than
// 15 minutes ago) can not increase exposure or pay out. Funding rows belong to exactly one account, so the restriction is isolated and safe;
// no pending obligation is ever cleared to reach READY. Returns the reason code or null.
export async function accountRecoveryGate(db: Pick<Tx, 'fundingPayment'>, accountId: string, nowMs = Date.now()): Promise<string | null> {
  if (isTest()) return null;
  try {
    const unresolved = await db.fundingPayment.count({
      where: { accountId, appliedAt: null, hourStart: { lte: new Date(nowMs - ACCOUNT_FUNDING_GATE_AFTER_MS) }, OR: [{ rate: null }, { oraclePrice: null }] },
    });
    return unresolved > 0 ? 'ACCOUNT_FUNDING_UNRESOLVED' : null;
  } catch (err) {
    logger.error({ err, accountId }, 'Account recovery gate could not be evaluated');
    return 'ACCOUNT_RECOVERY_UNKNOWN';
  }
}

// Polls the durable record. READY only while the record proves it (state READY, generation, owner, unexpired lease); every other result
// (missing row, RECOVERING, DEGRADED, expired lease, read failure) gates trading.
async function pollDurable() {
  try {
    const row = (await prisma.systemReadiness.findUnique({ where: { id: TRADING_ID } })) as RowShape | null;
    if (ownsLease) return; // the owner is governed by its own lease renewal
    if (isProvenReady(row)) {
      if (state !== 'READY') {
        logChange('READY', null);
        logger.warn({ state: 'READY' }, 'Following the durable trading readiness state');
      }
      state = 'READY';
      reason = null;
      generation = generationOf(row);
      validUntil = Math.min(leaseExpiryOf(row), Date.now() + LEASE_TTL_MS);
      return;
    }
    const why = !row ? 'READINESS_RECORD_MISSING' : row.state !== 'READY' ? row.reason || `READINESS_${row.state}` : 'READINESS_LEASE_EXPIRED';
    if (state === 'READY') degradeLocal(why, 'RECOVERING');
    else if (reason !== why) {
      logChange(state, why);
      reason = why;
    }
  } catch (err) {
    // A database that cannot be read means the risk state cannot be trusted
    if (!ownsLease) degradeLocal('READINESS_STATE_UNREADABLE');
    logger.error({ err }, 'Readiness state could not be read');
  }
}

function startDurableWatcher(intervalMs = 5_000) {
  if (watcher) return;
  watcher = setInterval(() => void pollDurable(), intervalMs);
}

// Instances started with ENABLE_JOBS=false never run recovery themselves: they follow the durable state of the instance that does.
// RK-03: they start RECOVERING and become READY only while a durable READY record with an unexpired lease exists. Without a record they stay gated.
export function followDurableReadiness(intervalMs = 5_000) {
  followDurable = true;
  if (!isTest()) {
    state = 'RECOVERING';
    reason = 'WAITING_FOR_DURABLE_READINESS';
    validUntil = 0;
  }
  void pollDurable();
  startDurableWatcher(intervalMs);
}

export function stopReadinessWatcher() {
  if (watcher) clearInterval(watcher);
  watcher = null;
  if (leaseTimer) clearInterval(leaseTimer);
  leaseTimer = null;
}