import cron from 'node-cron';
import { env, fundingEnabled } from '../config/env';
import { logger } from '../config/logger';
import { prisma, type Tx } from '../config/prisma';
import { toD, ZERO } from '../utils/decimal';
import { audit } from '../modules/audit/audit.service';
import { syncPurchaseWithPlisio } from '../modules/payments/payments.service';
import { applyPendingFunding, captureFundingBoundary, hourStartOf, replayMissedFundingBoundaries } from '../modules/markets/funding.service';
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
async function reconcileLedger() {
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

// Midnight ordering (Calculation V5.1 CE-11): book the funding of the closing hour first, then judge the prior day and open the new one.
// Missed boundaries are replayed first, so the closing hour exists even after a restart over midnight.
async function dailyResetInOrder() {
  if (fundingEnabled) {
    await replayMissedFundingBoundaries();
    await applyPendingFunding();
  }
  await runDailyReset();
}

// B32: everything that must be finished BEFORE the API accepts requests after a (re)start: missed funding hours, the midnight reset and
// the forced closes that were running when the process stopped. Safe to run on every start (every step is idempotent).
export async function runStartupRecovery() {
  await withJobLock('startup-recovery', async () => {
    await dailyResetInOrder();
    // Several steps, because a forced close needs up to three depth attempts (0 / 500 / 1000 ms) and the backstop afterwards
    for (let i = 0; i < 4; i++) {
      const progressed = await runForcedCloseWorker();
      if (progressed === 0) break;
      await new Promise((resolve) => setTimeout(resolve, 600));
    }
    logger.info('Startup recovery finished');
  });
}
const tasks: cron.ScheduledTask[] = [];

export function startJobs() {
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
        await replayMissedFundingBoundaries();
        await captureFundingBoundary(hourStartOf(Date.now()));
      }), utc),
      // Post the funding of closed hours as soon as the official rate is published (retries until it is)
      cron.schedule('20 * * * * *', safe('funding-apply', async () => void (await applyPendingFunding())), utc),
    );
  }
  // Catch-up: a reset that was missed while the server was down runs now (it skips accounts that already have today's reset)
  void safe('daily-reset-catchup', dailyResetInOrder)();

  tasks.push(
    // Every minute during the reset hour: the reset is idempotent per account and date, and an account whose closing-hour funding is
    // not booked yet is retried until it is (or 30 minutes passed)
    cron.schedule(`* ${env.DAILY_RESET_UTC_HOUR} * * *`, safe('daily-reset', dailyResetInOrder), utc),
    cron.schedule('*/5 * * * *', safe('stale-payments', checkStalePayments), utc),
    // Hedging between accounts, copy trading and latency abuse: findings become flags for staff review
    cron.schedule('2-57/5 * * * *', safe('abuse-scan', async () => void (await runAbuseScan())), utc),
    cron.schedule('15 * * * *', safe('ledger-reconciliation', reconcileLedger), utc),
    cron.schedule('30 0 * * *', safe('daily-report', dailyReport), utc),
    cron.schedule('0 3 * * *', safe('token-cleanup', cleanupTokens), utc),
  );
  logger.info('Background jobs started');
}

export function stopJobs() {
  stopOrderMatcher();
  if (monitorTimer) clearInterval(monitorTimer);
  if (forcedTimer) clearInterval(forcedTimer);
  tasks.forEach((t) => t.stop());
}