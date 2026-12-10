import cron from 'node-cron';
import { env, fundingEnabled } from '../config/env';
import { logger } from '../config/logger';
import { prisma, type Tx } from '../config/prisma';
import { toD, ZERO } from '../utils/decimal';
import { audit } from '../modules/audit/audit.service';
import { syncPurchaseWithPlisio } from '../modules/payments/payments.service';
import { releaseDueCommissions } from '../modules/affiliates/affiliates.service';
import { applyPendingFunding, captureFundingBoundary, hourStartOf, replayMissedFundingBoundaries, verifyFundingRecovery } from '../modules/markets/funding.service';
import { priceFeed } from '../modules/markets/price-feed';
import { INSTANCE_ID, recordRecoveryCompleted, recoveryCompletedSince, setReadiness, setReadinessLostHandler, stopReadinessWatcher } from '../modules/risk/readiness';
import { runAbuseScan } from '../modules/risk/abuse.service';
import { runDailyReset, runForcedCloseWorker, runRiskMonitor } from '../modules/risk/risk.service';
import { startOrderMatcher, stopOrderMatcher } from '../modules/trading/order-matcher';

// Stable 31 bit key of a lock name (FNV-1a), used for the PostgreSQL advisory lock.
function lockKeyOf(name: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < name.length; i++) {
    h ^= name.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h & 0x7fffffff;
}

// B32: DATABASE level mutual exclusion between several server instances. The in-process guards (monitorRunning, forcedRunning)
// only protect one process; this advisory lock is held for the whole job run by a transaction and released automatically when the
// transaction ends (also when the process dies), so two instances can never run the same job at the same time.
// Returns null when another instance already holds the lock.
async function withJobLock<T>(name: string, fn: () => Promise<T>, timeoutMs = 120_000): Promise<T | null> {
  return prisma.$transaction(
    async (tx: Tx) => {
      const rows = await tx.$queryRaw<Array<{ locked: boolean }>>`SELECT pg_try_advisory_xact_lock(${lockKeyOf(name)}::bigint) AS locked`;
      if (!rows[0]?.locked) return null;
      return fn();
    },
    { timeout: timeoutMs, maxWait: 5_000 },
  );
}

// Runs a job and logs failures instead of crashing the process. Scheduled (cron) jobs run under the database lock.
function safe(name: string, fn: () => Promise<void>) {
  return async () => {
    try {
      const ran = await withJobLock(`job:${name}`, async () => {
        await fn();
        return true;
      });
      if (ran === null) logger.debug({ job: name }, 'Background job skipped: another instance is running it');
    } catch (err) {
      logger.error({ err, job: name }, 'Background job failed');
    }
  };
}

// Compares every account balance with the sum of its ledger entries.
// A mismatch means something changed a balance outside the ledger.
async function reconcileLedger(): Promise<number> {
  // B31: both reads happen in ONE REPEATABLE READ transaction, so they see the same committed state. A fill that commits between the two
  // reads can no longer produce a false mismatch (a balance and a ledger sum from different moments).
  const { accounts, sumByAccount } = await prisma.$transaction(
    async (tx: Tx) => {
      const sums = await tx.ledgerEntry.groupBy({ by: ['accountId'], _sum: { amount: true } });
      const rows = await tx.tradingAccount.findMany({ select: { id: true, balance: true } });
      return { accounts: rows, sumByAccount: new Map(sums.map((s) => [s.accountId, toD(s._sum.amount ?? 0)])) };
    },
    { isolationLevel: 'RepeatableRead', timeout: 60_000, maxWait: 5_000 },
  );

  let mismatches = 0;
  for (const a of accounts) {
    const ledgerTotal = sumByAccount.get(a.id) ?? ZERO;
    if (!toD(a.balance).eq(ledgerTotal)) {
      // A true discrepancy: the evidence (balance, ledger total, difference, time) is preserved in the audit log
      mismatches++;
      const difference = toD(a.balance).minus(ledgerTotal);
      logger.error({ accountId: a.id, balance: a.balance.toString(), ledgerTotal: ledgerTotal.toString(), difference: difference.toString() }, 'LEDGER MISMATCH');
      await audit({ action: 'ledger.mismatch', entity: 'TradingAccount', entityId: a.id, metadata: { balance: a.balance.toString(), ledgerTotal: ledgerTotal.toString(), difference: difference.toString(), checkedAt: new Date().toISOString() } });
    }
  }
  logger.info({ accounts: accounts.length, mismatches }, 'Ledger reconciliation finished');
  return mismatches;
}

// Re-checks payments that stayed pending (missed or delayed callbacks).
async function checkStalePayments() {
  const cutoff = new Date(Date.now() - 5 * 60 * 1000);
  const pending = await prisma.purchase.findMany({
    where: { status: 'PENDING', plisioTxnId: { not: null }, createdAt: { lt: cutoff } },
    select: { id: true },
    take: 100,
  });
  for (const { id } of pending) {
    await syncPurchaseWithPlisio(id).catch((err) => logger.warn({ err, purchaseId: id }, 'Payment re-check failed'));
  }
}

// Daily summary written to the log (extend later: email, dashboard, CSV).
async function dailyReport() {
  const since = new Date(Date.now() - 86_400_000);
  const [signups, paid, breaches, payoutRequests] = await Promise.all([
    prisma.user.count({ where: { createdAt: { gte: since } } }),
    prisma.purchase.count({ where: { status: 'PAID', paidAt: { gte: since } } }),
    prisma.riskEvent.count({ where: { createdAt: { gte: since } } }),
    prisma.payout.count({ where: { createdAt: { gte: since } } }),
  ]);
  logger.info({ signups, paid, breaches, payoutRequests }, 'Daily report');
}

async function cleanupTokens() {
  const { count } = await prisma.emailToken.deleteMany({ where: { expiresAt: { lt: new Date() } } });
  const refresh = await prisma.refreshToken.deleteMany({ where: { expiresAt: { lt: new Date() } } });
  logger.info({ emailTokens: count, refreshTokens: refresh.count }, 'Expired tokens removed');
}

let monitorRunning = false;
let monitorTimer: NodeJS.Timeout | null = null;
let forcedRunning = false;
let forcedTimer: NodeJS.Timeout | null = null;
let recoveryStopped = false;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

// RK-03: recovery, funding capture / settlement and the daily reset share ONE database lock. They can never interleave, so a restart
// over a funding boundary cannot run the reset against half-recovered funding. Returns null when another worker holds the sequence.
const SEQUENCE_LOCK = 'sequence:funding-reset';
const withSequence = <T>(fn: () => Promise<T>): Promise<T | null> => withJobLock(SEQUENCE_LOCK, fn, 300_000);

// Midnight ordering (Calculation V5.1 CE-11): book the funding of the closing hour first, then judge the prior day and open the new one.
// Missed boundaries are replayed first, so the closing hour exists even after a restart over midnight.
// Returns false when the sequence lock is held by another worker (the caller must not treat that as success).
async function dailyResetInOrder(): Promise<boolean> {
  const ran = await withSequence(async () => {
    if (fundingEnabled) {
      await replayMissedFundingBoundaries();
      await applyPendingFunding();
    }
    await runDailyReset();
    return true;
  });
  if (ran === null) logger.debug('Daily reset sequence skipped: another worker holds the funding / reset lock');
  return ran === true;
}

// RK-02: a reset that is held (RESET_PENDING) is retried every few minutes, not only inside the reset hour.
async function retryHeldResets() {
  const held = await prisma.tradingAccount.count({ where: { status: 'ACTIVE', resetHoldSince: { not: null } } });
  if (held > 0) await dailyResetInOrder();
}

// RK-03: forced closes that were running when the process stopped. The worker runs until every batch is COMPLETED or the deadline passes
// (a fixed number of loop passes proves nothing). Returns the number of batches that are still open.
const FORCED_CLOSE_RECOVERY_DEADLINE_MS = 90_000;
async function drainForcedCloses(): Promise<number> {
  const deadline = Date.now() + FORCED_CLOSE_RECOVERY_DEADLINE_MS;
  for (;;) {
    const open = await prisma.forcedCloseBatch.count({ where: { state: { not: 'COMPLETED' } } });
    if (open === 0 || Date.now() > deadline) return open;
    await runForcedCloseWorker();
    await sleep(600);
  }
}

// RK-03: every required market / risk / ledger check. Trading readiness is granted only when all of them pass.
async function verifyRecovery() {
  const feed = priceFeed.status();
  // Every tracked market needs a fresh, verified reference set (book AND mark). One fresh symbol does not prove the others.
  const tracked = priceFeed.trackedSymbols();
  const staleSymbols = tracked.filter((symbol) => !priceFeed.isFresh(symbol));
  const marketReferenceOk = feed.connected && tracked.length > 0 && staleSymbols.length === 0;
  const funding = fundingEnabled ? await verifyFundingRecovery() : { ok: true as const };

  // A forced close that is still open must belong to an account that can NOT trade (breached / closing). An ACTIVE account with an
  // open batch is an inconsistent state: trading stays gated.
  const openBatches = await prisma.forcedCloseBatch.findMany({ where: { state: { not: 'COMPLETED' } }, select: { accountId: true } });
  const activeWithOpenBatch = openBatches.length === 0 ? 0 : await prisma.tradingAccount.count({ where: { id: { in: openBatches.map((b) => b.accountId) }, status: 'ACTIVE' } });
  const forcedCloseOk = activeWithOpenBatch === 0;

  // Ledger consistency: every account balance must equal the sum of its ledger entries before exposure or payouts are allowed again
  const ledgerMismatches = await reconcileLedger();
  const ledgerOk = ledgerMismatches === 0;

  const ok = marketReferenceOk && funding.ok && forcedCloseOk && ledgerOk;
  const reason = !marketReferenceOk
    ? 'MARKET_REFERENCE_MISSING'
    : !funding.ok
      ? 'FUNDING_RECOVERY_INCOMPLETE'
      : !forcedCloseOk
        ? 'FORCED_CLOSE_INCONSISTENT'
        : !ledgerOk
          ? 'LEDGER_INCONSISTENT'
          : null;
  return { ok, reason, checks: { marketReferenceOk, staleSymbols, funding, openForcedCloseBatches: openBatches.length, activeWithOpenBatch, ledgerMismatches } };
}

// One recovery attempt. Never throws: every failure becomes { ok: false, reason } and the caller retries with backoff.
async function recoveryAttempt(): Promise<{ ok: boolean; reason: string | null }> {
  const startedAt = Date.now();
  try {
    const outcome = await withJobLock(
      'startup-recovery',
      async () => {
        const sequenced = await dailyResetInOrder();
        if (!sequenced) return { ok: false, reason: 'FUNDING_RESET_SEQUENCE_BUSY' as string | null };
        await drainForcedCloses();
        const verdict = await verifyRecovery();
        if (verdict.ok) await recordRecoveryCompleted({ ...verdict.checks, completedAt: new Date().toISOString() });
        return { ok: verdict.ok, reason: verdict.reason };
      },
      300_000,
    );
    if (outcome !== null) return outcome;

    // Another instance owns the lock: a skipped lock is NOT a successful recovery. Wait for that instance to record a completed run.
    for (let waited = 0; waited < 60_000; waited += 2_000) {
      if (await recoveryCompletedSince(startedAt)) return { ok: true, reason: null };
      await sleep(2_000);
    }
    return { ok: false, reason: 'LOCK_HELD_BY_OTHER_INSTANCE' };
  } catch (err) {
    logger.error({ err }, 'Recovery attempt failed');
    return { ok: false, reason: `RECOVERY_ERROR: ${err instanceof Error ? err.message : 'unknown'}` };
  }
}

// B32 / RK-03: start-up recovery with durable readiness. The API starts listening at once (liveness, read-only routes and cancellation
// work), while exposure-increasing routes stay gated until every recovery check passed AND the READY record was durably committed.
// A failed attempt or a failed durable write moves to DEGRADED, raises an error log and is retried with controlled backoff.
// Safe to run on every start (every step is idempotent). Only one recovery loop runs per process.
let recoveryRunning = false;
export async function runStartupRecovery(): Promise<void> {
  if (recoveryRunning) return;
  recoveryRunning = true;
  recoveryStopped = false;
  try {
    await setReadiness('RECOVERING', 'STARTUP_RECOVERY', { instanceId: INSTANCE_ID });
    for (let attempt = 0; !recoveryStopped; attempt++) {
      const result = await recoveryAttempt();
      if (result.ok) {
        // READY counts only after the durable READY record (generation, owner lease, expiry) was committed
        if (await setReadiness('READY', null, { attempts: attempt + 1 })) {
          logger.info({ attempts: attempt + 1 }, 'Startup recovery finished, trading is ready');
          return;
        }
        result.reason = 'READINESS_PERSIST_FAILED';
      }
      await setReadiness('DEGRADED', result.reason, { attempt: attempt + 1 });
      logger.error({ attempt: attempt + 1, reason: result.reason }, 'STARTUP RECOVERY INCOMPLETE: trading stays gated, retrying');
      await sleep(Math.min(30_000, 1_000 * 2 ** Math.min(attempt, 5)));
    }
  } finally {
    recoveryRunning = false;
  }
}

const tasks: cron.ScheduledTask[] = [];

export function startJobs() {
  // RK-03: a READY instance that loses its lease (or whose durable record disappears) runs the recovery again
  setReadinessLostHandler(() => {
    if (recoveryStopped) return;
    void runStartupRecovery().catch((err) => logger.error({ err }, 'Recovery after a lost readiness lease stopped unexpectedly, trading stays gated'));
  });
  // Risk monitor: every 2 seconds, never overlapping with itself
  monitorTimer = setInterval(async () => {
    if (monitorRunning) return;
    monitorRunning = true;
    try {
      await withJobLock('worker:risk-monitor', () => runRiskMonitor(), 30_000);
    } catch (err) {
      logger.error({ err }, 'Risk monitor failed');
    } finally {
      monitorRunning = false;
    }
  }, 2000);

  // Durable forced closes (breach, maintenance margin, pass resolution): 3 fresh L2 attempts at 0 / 500 / 1000 ms, then the
  // verified-reference backstop. Every 500 ms, never overlapping with itself.
  forcedTimer = setInterval(async () => {
    if (forcedRunning) return;
    forcedRunning = true;
    try {
      await withJobLock('worker:forced-close', () => runForcedCloseWorker(), 30_000);
    } catch (err) {
      logger.error({ err }, 'Forced close worker failed');
    } finally {
      forcedRunning = false;
    }
  }, 500);

  // Resting limit / stop / TP / SL orders against the live order book
  startOrderMatcher();

  const utc = { timezone: 'UTC' };
  // Hourly funding is ON by default (V5.1 CE-10); FUNDING_ENABLED=false switches the cash flow off.
  if (fundingEnabled) {
    tasks.push(
      // Funding: snapshot of the open positions exactly on every UTC hour (6-field cron: second 0)
      // A boundary that was missed earlier (restart, outage) is replayed in the same run, oldest first
      cron.schedule('0 0 * * * *', safe('funding-capture', async () => {
        await withSequence(async () => {
          await replayMissedFundingBoundaries();
          await captureFundingBoundary(hourStartOf(Date.now()));
          return true;
        });
      }), utc),
      // Post the funding of closed hours as soon as the official rate is published (retries until it is)
      cron.schedule('20 * * * * *', safe('funding-apply', async () => void (await withSequence(async () => (await applyPendingFunding(), true)))), utc),
    );
  }
  // Catch-up: a reset that was missed while the server was down runs now (it skips accounts that already have today's reset)
  void safe('daily-reset-catchup', async () => void (await dailyResetInOrder()))();

  tasks.push(
    // Every minute during the reset hour: the reset is idempotent per account and date, and an account whose closing-hour funding is
    // not booked yet is retried until it is (or 30 minutes passed)
    cron.schedule(`* ${env.DAILY_RESET_UTC_HOUR} * * *`, safe('daily-reset', async () => void (await dailyResetInOrder())), utc),
    // RK-02: an account whose reset is held (RESET_PENDING) is retried outside the reset hour too
    cron.schedule('*/5 * * * *', safe('daily-reset-hold-retry', retryHeldResets), utc),
    cron.schedule('*/5 * * * *', safe('stale-payments', checkStalePayments), utc),
    // Affiliate commissions whose hold period is over become withdrawable
    cron.schedule('*/10 * * * *', safe('affiliate-commission-release', async () => void (await releaseDueCommissions(prisma))), utc),
    // Hedging between accounts, copy trading and latency abuse: findings become flags for staff review
    cron.schedule('2-57/5 * * * *', safe('abuse-scan', async () => void (await runAbuseScan())), utc),
    cron.schedule('15 * * * *', safe('ledger-reconciliation', async () => void (await reconcileLedger())), utc),
    cron.schedule('30 0 * * *', safe('daily-report', dailyReport), utc),
    cron.schedule('0 3 * * *', safe('token-cleanup', cleanupTokens), utc),
  );
  logger.info('Background jobs started');
}

export function stopJobs() {
  recoveryStopped = true;
  setReadinessLostHandler(null);
  stopReadinessWatcher();
  stopOrderMatcher();
  if (monitorTimer) clearInterval(monitorTimer);
  if (forcedTimer) clearInterval(forcedTimer);
  tasks.forEach((t) => t.stop());
}