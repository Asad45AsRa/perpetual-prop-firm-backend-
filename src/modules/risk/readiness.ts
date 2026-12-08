import { randomUUID } from 'crypto';
import { logger } from '../../config/logger';
import { prisma } from '../../config/prisma';

// =====================================================================
// RK-03: durable trading readiness, separate from liveness.
//   RECOVERING = start-up recovery (missed funding hours, midnight reset, forced closes) is running
//   READY      = every required recovery check succeeded, new exposure is allowed
//   DEGRADED   = a recovery check failed (DB error, funding failure, missing market reference, lock contention), recovery retries with backoff
// Liveness (/health) stays up in every state. Read-only routes, cancellation and risk-reducing orders stay available while trading is gated.
// The state is kept in memory for the fast order path and written to the SystemReadiness table so other instances and operators see it.
// =====================================================================

export type ReadinessState = 'RECOVERING' | 'READY' | 'DEGRADED';

export const INSTANCE_ID = randomUUID();

// Unit tests import the order engine without starting the server: they run as READY. The real server always starts as RECOVERING.
let state: ReadinessState = process.env.VITEST ? 'READY' : 'RECOVERING';
let reason: string | null = null;
let since = Date.now();
// An instance without background jobs does not own the recovery: it follows the durable state written by the instance that does
let followDurable = false;
let watcher: NodeJS.Timeout | null = null;

export const isTradingReady = (): boolean => state === 'READY';

export function readinessSnapshot() {
  return { state, reason, sinceMs: Date.now() - since, instanceId: INSTANCE_ID, followsDurableState: followDurable };
}

// Moves the state (memory first, then the durable record; a failed write never blocks the state change itself).
export async function setReadiness(next: ReadinessState, why: string | null = null, details?: Record<string, unknown>): Promise<void> {
  if (state !== next || reason !== why) {
    logger[next === 'READY' ? 'info' : 'warn']({ from: state, to: next, reason: why }, 'Trading readiness changed');
    since = Date.now();
  }
  state = next;
  reason = why;
  try {
    await prisma.systemReadiness.upsert({
      where: { id: 'trading' },
      create: { id: 'trading', state: next, reason: why, instanceId: INSTANCE_ID, details: (details ?? {}) as never },
      update: { state: next, reason: why, instanceId: INSTANCE_ID, details: (details ?? {}) as never },
    });
  } catch (err) {
    logger.error({ err, state: next }, 'Could not persist the readiness state');
  }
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

// Instances started with ENABLE_JOBS=false never run recovery themselves: they follow the durable state of the instance that does.
// Without any durable record they stay READY (single instance setups and tests keep working).
export function followDurableReadiness(intervalMs = 5_000) {
  followDurable = true;
  state = 'READY';
  const poll = async () => {
    try {
      const row = await prisma.systemReadiness.findUnique({ where: { id: 'trading' } });
      const next: ReadinessState = !row ? 'READY' : (row.state as ReadinessState);
      if (next !== state) {
        state = next;
        reason = row?.reason ?? null;
        since = Date.now();
        logger.warn({ state: next }, 'Following the durable trading readiness state');
      }
    } catch (err) {
      // A database that cannot be read means the risk state cannot be trusted
      state = 'DEGRADED';
      reason = 'READINESS_STATE_UNREADABLE';
      logger.error({ err }, 'Readiness state could not be read');
    }
  };
  void poll();
  watcher = setInterval(() => void poll(), intervalMs);
}

export function stopReadinessWatcher() {
  if (watcher) clearInterval(watcher);
  watcher = null;
}