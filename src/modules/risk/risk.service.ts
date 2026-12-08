import type { AccountStatus, Prisma, RiskEventType } from '@prisma/client';
import { env, fundingEnabled } from '../../config/env';
import { logger } from '../../config/logger';
import { prisma, type Tx } from '../../config/prisma';
import { Decimal, toD, ZERO } from '../../utils/decimal';
import { audit } from '../audit/audit.service';
import { postLedgerEntry } from '../ledger/ledger.service';
import { priceFeed } from '../markets/price-feed';
import { getSetting } from '../settings/settings.service';
import { computeAccountSnapshot, type AccountSnapshot } from '../trading/account-snapshot';
import { recordAccountEvent } from '../trading/account-events';
import { feeAmount, resolveFeeRate } from '../trading/engine/fees';
import { cancelActiveOrders, lockAccount as lockAccountRow } from '../trading/order-engine';
import { tradingEvents } from '../trading/trading-events';
import { buildRuleSnapshot, rulesOf, type RuleSnapshotJson } from './account-rules';
import { openBatches, startForcedClose, stepForcedClose, summarizeBatch } from './forced-close.service';
import { latestBreachEvent } from './breach-review.service';
import { computeFloors, evalEligibleNet, evaluateRisk, isEligibleTargetMet, isHardBreach, latestResetBoundary, reviewDeadlineOf, tradingDateOf, type RiskInput, type RiskResult } from './risk-rules';
import { computePerformanceMetrics } from './performance-metrics';
import { riskUsage } from './risk-guards';
import { notifyRiskOutcomes } from './risk-notifications';


// =====================================================================
// Risk engine, challenge evaluation and automatic account restrictions.
// Rules: Perpeye Trading Terminal v1.0 Complete Implementation Specification (23 Nov 2026), sections 8, 10 and 14.
//
// Risk Engine V5.1 (Calculation V5.1, Risk V5.1, Trading V5.2). Event priority on every fresh evaluation:
//   1. daily / static hard breach  -> the decision and the FAILED status are persisted FIRST, working orders are cancelled, then
//                                     a durable forced close runs (3 fresh L2 attempts, then a verified-reference backstop)
//   2. maintenance margin          -> CLOSURE_PENDING while the durable forced close runs, then ACTIVE again (no penalty)
//   3. evaluation pass             -> PASS_CANDIDATE: flatten, then on the ELIGIBLE closed net
//                                     (closed PnL - booked fees + min(0, net booked funding)) >= target and no breach: PASSED once,
//                                     one funded account from the ORIGINAL Starting Trading Power. No minimum trading days.
// Every rule reads the immutable rule snapshot of the account (never the live plan). Equity includes confirmed unbooked funding.
// A decision is NEVER taken on a stale mark price: the account is evaluated again with the first fresh mark.
// Every decision runs inside one transaction that holds the account row lock, and is re-evaluated under that lock,
// so two simultaneous checks or an order that fills in between can never produce two outcomes.
// =====================================================================

// Legacy marker (kept for older imports). Since V5.1 a pass is decided on the eligible closed net after the account is flat.
// Raised inside the pass transaction when the settled balance (after the closing fees) is below the target.
// The transaction rolls back, so nothing is closed or cancelled for a pass that did not happen.
class PassNotSettledError extends Error {
  constructor(
    public settledBalance: Decimal,
    public targetBalance: Decimal,
  ) {
    super('Net settled balance is below the profit target');
  }
}

type ClosedFill = {
  symbol: string;
  side: string;
  size: string;
  price: string;
  fee: string;
  realizedPnl: string;
};

type AccountWithPlan = Prisma.TradingAccountGetPayload<{ include: { plan: true } }>;

type Outcome =
  | { kind: 'BREACHED'; breach: string; accountStatus: AccountStatus }
  | { kind: 'MARGIN_CLOSE' }
  | { kind: 'PASS_CANDIDATE' }
  | { kind: 'PASSED'; fundedAccountId: string };

// All marks of the open positions are fresh (a flat account is always evaluable).
const marksFresh = (snapshot: AccountSnapshot): boolean => snapshot.positions.every((p) => priceFeed.isMarkFresh(p.symbol));

function riskInputOf(account: AccountWithPlan, equity: Decimal, estimatedExitFees?: Decimal): RiskInput {
  // Immutable rule snapshot of the account; the live plan row is only the fallback of accounts that predate it
  const rules = rulesOf(account);
  return {
    stage: account.stage,
    startingBalance: toD(account.startingBalance),
    dayStartBalance: toD(account.dayStartBalance),
    dailyLossPct: rules.dailyLossPct,
    maxDrawdownPct: rules.maxDrawdownPct,
    profitTargetPct: rules.profitTargetPct,
    equity,
    estimatedExitFees,
  };
}

// Evidence stored with every risk event (equity, floors, marks and time) so a decision can be reproduced in a dispute.
function evidenceOf(account: AccountWithPlan, result: RiskResult, snapshot: AccountSnapshot): Prisma.InputJsonObject {
  return {
    at: new Date().toISOString(),
    stage: account.stage,
    startingBalance: toD(account.startingBalance).toString(),
    dayStartBalance: toD(account.dayStartBalance).toString(),
    balance: snapshot.balance.toString(),
    equity: snapshot.equity.toString(),
    unrealizedPnl: snapshot.unrealizedPnl.toString(),
    dailyAllowance: result.dailyAllowance.toString(),
    dailyFloor: result.dailyFloor.toString(),
    staticFloor: result.staticFloor.toString(),
    effectiveFloor: result.effectiveFloor.toString(),
    bindingRule: result.bindingRule,
    // Both observed values are kept when the equity reached both floors on the same event
    dailyFloorHit: snapshot.equity.lte(result.dailyFloor),
    staticFloorHit: snapshot.equity.lte(result.staticFloor),
    ruleVersion: rulesOf(account).ruleVersion,
    liabilities: snapshot.liabilities.toString(),
    holds: snapshot.holds.toString(),
    // Kept under the older names as well, so existing admin screens keep working
    dailyLoss: result.dailyLoss.toString(),
    dailyLossLimit: result.dailyLossLimit.toString(),
    drawdown: result.drawdown.toString(),
    drawdownLimit: result.drawdownLimit.toString(),
    maintenanceMargin: snapshot.maintenanceMargin.toString(),
    marks: snapshot.positions.map((p) => ({
      symbol: p.symbol,
      side: p.side,
      size: p.size.toString(),
      mark: p.markPrice.toString(),
      markAgeMs: priceFeed.markAgeMs(p.symbol),
    })),
  };
}

async function recordEvent(tx: Tx, accountId: string, type: RiskEventType, details: Prisma.InputJsonValue) {
  const event = await tx.riskEvent.create({ data: { accountId, type, details } });
  await recordAccountEvent(tx, accountId, 'RISK', { riskEventId: event.id, type });
  return event;
}

// Taker fees that closing every open position at the current marks would cost.
// Same rate resolution and rounding as a real fill, so the projection matches the booked fee.
async function estimateExitFees(tx: Tx, snapshot: AccountSnapshot): Promise<Decimal> {
  if (snapshot.positions.length === 0) return ZERO;
  const [settings, markets] = await Promise.all([
    getSetting('trading'),
    tx.market.findMany({
      where: { id: { in: snapshot.positions.map((p) => p.marketId) } },
      select: { id: true, marketType: true, takerFeeRate: true },
    }),
  ]);
  const byId = new Map(markets.map((m) => [m.id, m]));

  let total = ZERO;
  for (const p of snapshot.positions) {
    const market = byId.get(p.marketId);
    if (!market) continue;
    const rate = resolveFeeRate({ marketType: market.marketType, liquidity: 'TAKER', schedule: settings.fees, takerOverride: market.takerFeeRate });
    total = total.plus(feeAmount(p.notional, rate));
  }
  return total;
}

// Number of distinct UTC days with at least one fill.
async function countTradingDays(client: Tx, accountId: string): Promise<number> {
  const rows = await client.$queryRaw<{ days: bigint }[]>`SELECT COUNT(DISTINCT DATE("createdAt")) AS days FROM "Fill" WHERE "accountId" = ${accountId}::uuid`;
  return Number(rows[0]?.days ?? 0);
}

// Eligible closed net of an evaluation account (Calculation V5.1 CE-12):
//   ClosedRealizedTradePnL - BookedTradeFees + min(0, NetBookedFunding)
// Floating profit, positive funding and payouts never count. Read from the append-only fills and the booked funding rows.
export async function eligibleNetOf(client: Tx, accountId: string) {
  const [fills, funding] = await Promise.all([
    client.fill.aggregate({ where: { accountId }, _sum: { realizedPnl: true, fee: true } }),
    client.fundingPayment.aggregate({ where: { accountId, appliedAt: { not: null } }, _sum: { amount: true } }),
  ]);
  const closedPnl = toD(fills._sum.realizedPnl ?? 0);
  const fees = toD(fills._sum.fee ?? 0);
  const netFunding = toD(funding._sum.amount ?? 0);
  return { closedPnl, fees, netFunding, net: evalEligibleNet(closedPnl, fees, netFunding) };
}

// ----------------------------- lock / close -----------------------------

// Persists the decision FIRST (cancel working orders, new status, risk event), then opens the durable forced close of every
// open position (3 fresh L2 attempts, then the verified-reference backstop). Runs inside the caller's transaction.
// The positions may still be open when this returns: the forced-close worker finishes them (runForcedCloseWorker).
async function applyLock(tx: Tx, accountId: string, status: AccountStatus, eventType: RiskEventType, reason: string, details: Prisma.InputJsonObject, actorId?: string) {
  // Working orders (limits, stops, TP / SL) must not fire after the account is locked
  await cancelActiveOrders(tx, accountId, `RISK_${eventType}`);
  await tx.tradingAccount.update({ where: { id: accountId }, data: { status, statusReason: reason } });

  const event = await recordEvent(tx, accountId, eventType, details);
  // An open PASS / MAINTENANCE close of the same account continues as a BREACH close (a breach outranks them)
  await tx.forcedCloseBatch.updateMany({ where: { accountId, state: { not: 'COMPLETED' } }, data: { kind: 'BREACH', riskEventId: event.id } });
  const batch = await startForcedClose(tx, accountId, 'BREACH', event.id);
  await audit({ actorId, action: `risk.${eventType.toLowerCase()}`, entity: 'TradingAccount', entityId: accountId, metadata: { ...details, forcedCloseBatchId: batch.id } }, tx);
  if (batch.state === 'COMPLETED') await completeBatchBookkeeping(tx, batch.id);
}

// When a batch is completed: the closing fills and the final balance are attached to the risk event that started it
// (older admin screens read closedFills / balanceAfterClose from the breach event).
async function completeBatchBookkeeping(tx: Tx, batchId: string) {
  const batch = await tx.forcedCloseBatch.findUniqueOrThrow({ where: { id: batchId } });
  const closed = await summarizeBatch(tx, batch);
  const account = await tx.tradingAccount.findUniqueOrThrow({ where: { id: batch.accountId }, select: { balance: true } });
  const extra = { closedFills: closed, balanceAfterClose: toD(account.balance).toString(), forcedCloseBatchId: batch.id, forcedCloseCompletedAt: new Date().toISOString() };
  if (batch.riskEventId) {
    const event = await tx.riskEvent.findUnique({ where: { id: batch.riskEventId }, select: { details: true } });
    if (event) await tx.riskEvent.update({ where: { id: batch.riskEventId }, data: { details: { ...((event.details as Prisma.JsonObject) ?? {}), ...extra } } });
  }
  await tx.riskEvent.create({ data: { accountId: batch.accountId, type: 'FORCED_CLOSE', details: { kind: batch.kind, attempts: batch.attempts, ...extra } } });
  await recordAccountEvent(tx, batch.accountId, 'FORCED_CLOSE', { batchId, state: 'COMPLETED', kind: batch.kind });
}

// Close positions, lock the account and write the risk event (used by admin and system actions).
// Idempotent: an automatic lock only applies to an ACTIVE account, so the same breach arriving twice is recorded once.
// A manual lock applies unless the account already has the requested status. Returns true when the lock was applied.
export async function lockAccount(
  accountId: string,
  status: AccountStatus,
  eventType: RiskEventType,
  reason: string,
  details: Prisma.InputJsonObject = {},
  actorId?: string,
): Promise<boolean> {
  const applied = await prisma.$transaction(
    async (tx) => {
      await lockAccountRow(tx, accountId);
      const current = await tx.tradingAccount.findUnique({ where: { id: accountId }, select: { status: true } });
      if (!current) return false;
      const manual = eventType === 'MANUAL_LOCK';
      if (manual ? current.status === status : current.status !== 'ACTIVE') return false;
      await applyLock(tx, accountId, status, eventType, reason, details, actorId);
      return true;
    },
    { timeout: 15_000 },
  );
  if (applied) tradingEvents.accountChanged(accountId, 'risk');
  return applied;
}

// Maintenance margin forced close (Risk V5.1 RE-14): the account is healthy (no daily / static breach) but its equity fell to the
// total maintenance threshold. Working orders are cancelled and the account is CLOSURE_PENDING (no new exposure) while the durable
// forced close runs, with NO extra penalty (only the ordinary taker fee). When flat it returns to ACTIVE.
async function forceCloseForMargin(tx: Tx, accountId: string, details: Prisma.InputJsonObject) {
  await cancelActiveOrders(tx, accountId, 'RISK_MAINTENANCE_MARGIN');
  await tx.tradingAccount.update({ where: { id: accountId }, data: { status: 'CLOSURE_PENDING', statusReason: 'Maintenance margin forced close' } });
  const event = await recordEvent(tx, accountId, 'LIQUIDATION', details);
  const batch = await startForcedClose(tx, accountId, 'MAINTENANCE', event.id);
  await audit({ action: 'risk.maintenance_margin_close', entity: 'TradingAccount', entityId: accountId, metadata: { ...details, forcedCloseBatchId: batch.id } }, tx);
  // Everything closed at the first attempt: the account returns to ACTIVE right away (otherwise the worker finishes the batch)
  if (batch.state === 'COMPLETED') await finalizeBatch(tx, batch.id);
}

// Challenge passed (Risk V5.1 RE-19): the account is flat and every closing fee / funding row is booked, the ELIGIBLE closed net
// reached the profit target and there is no breach. The evaluation account is frozen (PASSED, history stays read-only) and exactly
// ONE funded account is created from the ORIGINAL Starting Trading Power (evaluation profit is never carried over).
async function passChallenge(tx: Tx, account: AccountWithPlan, result: RiskResult, snapshot: AccountSnapshot, eligible: { closedPnl: Decimal; fees: Decimal; netFunding: Decimal; net: Decimal }): Promise<string> {
  const accountId = account.id;
  const rules = rulesOf(account);

  // Exactly one stage transition: a repeated call returns the funded account that already exists
  const existing = await tx.tradingAccount.findFirst({ where: { sourceAccountId: accountId, stage: 'FUNDED' }, select: { id: true } });
  if (existing) return existing.id;

  await tx.tradingAccount.update({ where: { id: accountId }, data: { status: 'PASSED', statusReason: 'Profit target reached' } });

  // The funded account starts again at the ORIGINAL Starting Trading Power and keeps the saved rules of the evaluation account
  const baseSnapshot = (account.ruleSnapshot as unknown as RuleSnapshotJson | null) ?? (buildRuleSnapshot(account.plan, rules.startingBalance, 'CHALLENGE', rules.profitSplitPct) as unknown as RuleSnapshotJson);
  const fundedSnapshot = { ...baseSnapshot, stage: 'FUNDED', profitTargetPct: '0', sourceAccountId: accountId, createdAt: new Date().toISOString() };
  const funded = await tx.tradingAccount.create({
    data: {
      userId: account.userId,
      planId: account.planId,
      sourceAccountId: account.id,
      stage: 'FUNDED',
      startingBalance: rules.startingBalance.toFixed(),
      highWaterMark: rules.startingBalance.toFixed(),
      dayStartBalance: rules.startingBalance.toFixed(),
      dayStartEquity: rules.startingBalance.toFixed(),
      ruleSnapshot: fundedSnapshot as unknown as Prisma.InputJsonObject,
    },
  });
  await postLedgerEntry(tx, {
    accountId: funded.id,
    type: 'DEPOSIT',
    amount: rules.startingBalance,
    refType: 'challenge',
    refId: account.id,
    idempotencyKey: `funded:${funded.id}:initial`,
    description: 'Funded account activation',
  });

  const details: Prisma.InputJsonObject = {
    ...evidenceOf(account, result, snapshot),
    profit: result.profit.toString(),
    targetBalance: result.targetBalance.toString(),
    profitTarget: result.profitTarget.toString(),
    // Eligible closed net = closed realized PnL - booked trade fees + min(0, net booked funding)
    eligibleClosedNet: eligible.net.toString(),
    closedRealizedPnl: eligible.closedPnl.toString(),
    bookedTradeFees: eligible.fees.toString(),
    netBookedFunding: eligible.netFunding.toString(),
    netSettledBalance: snapshot.balance.toString(),
    fundedAccountId: funded.id,
  };
  await recordEvent(tx, accountId, 'PROFIT_TARGET_REACHED', details);
  await recordAccountEvent(tx, accountId, 'PASS', { fundedAccountId: funded.id });
  await audit({ action: 'risk.challenge_passed', entity: 'TradingAccount', entityId: accountId, metadata: details }, tx);
  return funded.id;
}

// The target was reached on a projection while positions are still open: PASS_CANDIDATE (Risk V5.1 RE-19). New exposure is blocked,
// working orders are cancelled and the durable close flattens the account. The pass is decided when it is flat (finalizePass).
async function enterPassCandidate(tx: Tx, account: AccountWithPlan, result: RiskResult, snapshot: AccountSnapshot, projected: Decimal): Promise<Outcome> {
  await cancelActiveOrders(tx, account.id, 'PASS_CANDIDATE');
  await tx.tradingAccount.update({ where: { id: account.id }, data: { status: 'PASS_CANDIDATE', statusReason: 'Profit target projected, positions are being closed' } });
  const event = await recordEvent(tx, account.id, 'PASS_CANDIDATE', { ...evidenceOf(account, result, snapshot), projectedEligibleNet: projected.toString(), profitTarget: result.profitTarget.toString() });
  const batch = await startForcedClose(tx, account.id, 'PASS', event.id);
  // Flat after the first attempt: the pass is decided now (PASSED, failed by a simultaneous breach, or back to ACTIVE)
  if (batch.state === 'COMPLETED') return (await finalizeBatch(tx, batch.id)) ?? { kind: 'PASS_CANDIDATE' };
  return { kind: 'PASS_CANDIDATE' };
}

// Fails the account (hard breach): status, evidence and risk event are persisted FIRST, then the durable forced close starts.
async function failAccount(tx: Tx, account: AccountWithPlan, result: RiskResult, snapshot: AccountSnapshot): Promise<Outcome> {
  const status: AccountStatus = account.stage === 'CHALLENGE' ? 'BREACHED' : 'DISABLED';
  const type: RiskEventType = result.breach === 'DAILY_LOSS' ? 'DAILY_LOSS_BREACH' : 'MAX_DRAWDOWN_BREACH';
  const evidence = evidenceOf(account, result, snapshot);
  const breachedAt = new Date();
  await applyLock(tx, account.id, status, type, `Rule breached: ${result.breach}`, {
    ...evidence,
    breachedAt: breachedAt.toISOString(),
    // The trader may ask for a technical review until this moment (72 hours)
    reviewDeadline: reviewDeadlineOf(breachedAt).toISOString(),
  });
  return { kind: 'BREACHED', breach: result.breach!, accountStatus: status };
}

// ----------------------------- evaluation -----------------------------

// The authoritative evaluation. Holds the account row lock, reads the state again and applies at most the first matching rule
// of the priority list. Returns what happened (empty = nothing to do).
async function enforceInTx(tx: Tx, accountId: string): Promise<Outcome[]> {
  await lockAccountRow(tx, accountId);
  const outcomes: Outcome[] = [];

  // A margin close can be followed by a fee-driven breach, so the state is evaluated again after it (at most 3 rounds)
  for (let round = 0; round < 3; round++) {
    const account = await tx.tradingAccount.findUnique({ where: { id: accountId }, include: { plan: true } });
    if (!account || account.status !== 'ACTIVE') break;

    const snapshot = await computeAccountSnapshot(tx, accountId);
    // Never fail, liquidate or pass an account on a stale mark: wait for the first fresh mark
    if (!marksFresh(snapshot)) break;

    const result = evaluateRisk(riskInputOf(account, snapshot.equity));

    // 1) Hard breach: daily or static floor reached (equality fails the account). Persisted first, then the durable forced close.
    if (result.breach) {
      outcomes.push(await failAccount(tx, account, result, snapshot));
      break;
    }

    // 2) Maintenance margin: only for a healthy account (the account stays ACTIVE)
    if (snapshot.positions.length > 0 && snapshot.equity.lte(snapshot.maintenanceMargin)) {
      await forceCloseForMargin(tx, accountId, { ...evidenceOf(account, result, snapshot), reason: 'MAINTENANCE_MARGIN' });
      outcomes.push({ kind: 'MARGIN_CLOSE' });
      continue;
    }

    // 3) Evaluation target (eligible closed net, no minimum trading days). Never while a funding debit is due but not booked.
    if (round === 0 && result.targetEnabled && snapshot.equity.gte(result.targetBalance) && snapshot.liabilities.lte(0)) {
      const exitFees = await estimateExitFees(tx, snapshot);
      const eligible = await eligibleNetOf(tx, accountId);
      // Projection: closed eligible net + floating PnL - the exit fees of closing everything now
      const projected = eligible.net.plus(snapshot.unrealizedPnl).minus(exitFees);
      if (!isEligibleTargetMet(projected, result.profitTarget)) break;
      const net = evaluateRisk(riskInputOf(account, snapshot.equity, exitFees));
      if (snapshot.positions.length === 0) {
        // Already flat: the eligible closed net is final
        if (!isEligibleTargetMet(eligible.net, result.profitTarget)) break;
        const fundedAccountId = await passChallenge(tx, account, net, snapshot, eligible);
        outcomes.push({ kind: 'PASSED', fundedAccountId });
      } else {
        outcomes.push(await enterPassCandidate(tx, account, net, snapshot, projected));
      }
    }
    break;
  }
  return outcomes;
}

// Checks one account against all rules and enforces the result.
// The cheap check below runs without a lock on every call; the account row lock is only taken when a rule may apply.
export async function evaluateAccount(accountId: string) {
  const account = await prisma.tradingAccount.findUnique({ where: { id: accountId }, include: { plan: true } });
  if (!account || account.status !== 'ACTIVE') return;

  const snapshot = await prisma.$transaction((tx) => computeAccountSnapshot(tx, accountId));
  // Stale marks: no breach, no liquidation, no pass (spec section 6 "Data outage")
  if (!marksFresh(snapshot)) return;

  // Peak equity (information only: the static drawdown floor never trails)
  if (snapshot.equity.gt(toD(account.highWaterMark))) {
    await prisma.tradingAccount.update({ where: { id: accountId }, data: { highWaterMark: snapshot.equity.toFixed() } });
  }

  const quick = evaluateRisk(riskInputOf(account, snapshot.equity));
  const maintenanceHit = snapshot.positions.length > 0 && snapshot.equity.lte(snapshot.maintenanceMargin);
  // No minimum trading days (V5.1): the equity reaching the target balance is only the cheap pre-filter, the decision uses the eligible net
  const targetCandidate = !quick.breach && quick.targetEnabled && snapshot.equity.gte(quick.targetBalance) && snapshot.liabilities.lte(0);
  if (!quick.breach && !maintenanceHit && !targetCandidate) return;

  let outcomes: Outcome[];
  try {
    outcomes = await prisma.$transaction((tx) => enforceInTx(tx, accountId), { timeout: 15_000, maxWait: 5_000 });
  } catch (err) {
    if (err instanceof PassNotSettledError) {
      logger.info({ accountId, settled: err.settledBalance.toString(), target: err.targetBalance.toString() }, 'Profit target not reached after the exit fees, no pass');
      return;
    }
    throw err;
  }
  if (outcomes.length === 0) return;

  tradingEvents.accountChanged(accountId, 'risk');
  for (const o of outcomes) {
    if (o.kind === 'BREACHED') logger.warn({ accountId, breach: o.breach, status: o.accountStatus }, 'Account breached and locked');
    else if (o.kind === 'MARGIN_CLOSE') logger.warn({ accountId }, 'Positions force-closed at the maintenance margin threshold');
    else if (o.kind === 'PASS_CANDIDATE') logger.info({ accountId }, 'Profit target projected, account is flattening (PASS_CANDIDATE)');
    else logger.info({ accountId, fundedAccountId: o.fundedAccountId }, 'Challenge passed');
  }
  // Tell the trader about a breach or a pass: best effort, after the commit, never blocks or fails the risk engine
  void notifyRiskOutcomes(accountId, outcomes);
}

// Accounts evaluated at the same time by one monitor run (each evaluation is its own transaction with its own account lock)
const MONITOR_CHUNK = 5;

// Evaluates every active account that currently holds open positions.
// The accounts are checked in small parallel groups, so a long list of accounts cannot make one run slower than the 2 second cycle.
export async function runRiskMonitor() {
  const accounts = await prisma.tradingAccount.findMany({
    where: { status: 'ACTIVE', positions: { some: { size: { gt: 0 } } } },
    select: { id: true },
  });
  for (let i = 0; i < accounts.length; i += MONITOR_CHUNK) {
    await Promise.all(
      accounts.slice(i, i + MONITOR_CHUNK).map(async ({ id }) => {
        try {
          await evaluateAccount(id);
        } catch (err) {
          logger.error({ err, accountId: id }, 'Risk evaluation failed');
        }
      }),
    );
  }
}

// ----------------------------- forced close worker -----------------------------

// Final step of a completed batch. MAINTENANCE returns the account to ACTIVE, PASS decides the pass on the ELIGIBLE closed net,
// BREACH has nothing left to do (the account is already failed).
async function finalizeBatch(tx: Tx, batchId: string): Promise<Outcome | null> {
  await completeBatchBookkeeping(tx, batchId);
  const batch = await tx.forcedCloseBatch.findUniqueOrThrow({ where: { id: batchId } });
  const account = await tx.tradingAccount.findUnique({ where: { id: batch.accountId }, include: { plan: true } });
  if (!account) return null;

  if (batch.kind === 'MAINTENANCE') {
    if (account.status === 'CLOSURE_PENDING') {
      await tx.tradingAccount.update({ where: { id: account.id }, data: { status: 'ACTIVE', statusReason: null } });
      await recordAccountEvent(tx, account.id, 'RISK', { maintenanceCloseCompleted: true, batchId });
    }
    return { kind: 'MARGIN_CLOSE' };
  }

  if (batch.kind === 'PASS' && account.status === 'PASS_CANDIDATE') {
    const snapshot = await computeAccountSnapshot(tx, account.id);
    const exitFees = ZERO; // flat: nothing left to close
    const result = evaluateRisk(riskInputOf(account, snapshot.equity, exitFees));
    // A verified hard breach on the same authoritative state always wins over the pass
    if (result.breach) return failAccount(tx, account, result, snapshot);
    const eligible = await eligibleNetOf(tx, account.id);
    if (snapshot.liabilities.lte(0) && isEligibleTargetMet(eligible.net, result.profitTarget)) {
      const fundedAccountId = await passChallenge(tx, account, result, snapshot, eligible);
      return { kind: 'PASSED', fundedAccountId };
    }
    // After the real closing costs the target is not met: the evaluation continues
    await tx.tradingAccount.update({ where: { id: account.id }, data: { status: 'ACTIVE', statusReason: null } });
    await recordEvent(tx, account.id, 'PASS_CANDIDATE', { outcome: 'TARGET_NOT_REACHED_AFTER_CLOSE', eligibleClosedNet: eligible.net.toString(), profitTarget: result.profitTarget.toString(), fundingDue: snapshot.liabilities.toString() });
    return null;
  }
  return null;
}

// A breach that appears while a PASS / MAINTENANCE close is running outranks it (the account fails, the same batch continues).
async function escalateIfBreached(tx: Tx, accountId: string): Promise<Outcome | null> {
  const account = await tx.tradingAccount.findUnique({ where: { id: accountId }, include: { plan: true } });
  if (!account || (account.status !== 'PASS_CANDIDATE' && account.status !== 'CLOSURE_PENDING')) return null;
  const snapshot = await computeAccountSnapshot(tx, accountId);
  if (!marksFresh(snapshot)) return null;
  const result = evaluateRisk(riskInputOf(account, snapshot.equity));
  return result.breach ? failAccount(tx, account, result, snapshot) : null;
}

// Runs one step of every open forced-close batch (called every 500 ms by the job runner). Safe on several instances: each batch
// step holds the account row lock and every slice has a unique attemptId.
export async function runForcedCloseWorker(now: Date = new Date()): Promise<number> {
  const open = await prisma.$transaction((tx) => openBatches(tx));
  let progressed = 0;
  for (const { id, accountId } of open) {
    try {
      const outcome = await prisma.$transaction(
        async (tx) => {
          await lockAccountRow(tx, accountId);
          const batch = await tx.forcedCloseBatch.findUnique({ where: { id } });
          if (!batch || batch.state === 'COMPLETED') return { done: false as const, outcome: null };
          let escalated: Outcome | null = null;
          if (batch.kind !== 'BREACH') escalated = await escalateIfBreached(tx, accountId);
          const step = await stepForcedClose(tx, id, now);
          if (!step.completed) return { done: false as const, outcome: escalated };
          const final = await finalizeBatch(tx, id);
          return { done: true as const, outcome: final ?? escalated };
        },
        { timeout: 15_000, maxWait: 5_000 },
      );
      progressed++;
      if (outcome.done || outcome.outcome) {
        tradingEvents.accountChanged(accountId, 'risk');
        if (outcome.outcome) void notifyRiskOutcomes(accountId, [outcome.outcome]);
        // A completed maintenance close or a failed pass can be followed by another rule (fee driven breach)
        if (outcome.done) await evaluateAccount(accountId).catch((err) => logger.error({ err, accountId }, 'Risk check after forced close failed'));
      }
    } catch (err) {
      logger.error({ err, batchId: id, accountId }, 'Forced close step failed');
    }
  }
  return progressed;
}

// ----------------------------- daily reset -----------------------------

const RESET_CHUNK = 5;
// RK-02: closing-hour funding that is still unresolved after this long is ESCALATED (audit + error log). It is an alert threshold only:
// it never lets the reset finish by itself. The account stays in the RESET_PENDING hold until the funding is settled or an
// authorised risk operator approves a documented exception (approveResetHoldException).
const FUNDING_SETTLE_WAIT_MS = env.RESET_HOLD_ESCALATION_MS;

// RK-01: why the reset of one account can not be finalised yet (null = every closing-hour condition is met).
//  1. the boundary capture of the closing hour exists and is COMPLETE (an explicit zero-position record counts as evidence)
//  2. no funding row of the closing hour or an older hour is unsettled for this account
// Missing evidence holds the reset for review. A breach is never reconstructed from guessed marks.
async function closingHourHoldReason(tx: Tx, accountId: string, boundary: Date): Promise<string | null> {
  if (!fundingEnabled) return null;
  const record = await tx.fundingBoundary.findUnique({ where: { hourStart: boundary }, select: { captureComplete: true } });
  if (!record) return 'CLOSING_HOUR_CAPTURE_MISSING';
  if (!record.captureComplete) return 'CLOSING_HOUR_CAPTURE_INCOMPLETE';
  const unsettled = await tx.fundingPayment.count({ where: { accountId, appliedAt: null, hourStart: { lte: boundary } } });
  return unsettled > 0 ? 'CLOSING_HOUR_FUNDING_UNSETTLED' : null;
}

// Persists the RESET_PENDING hold on the account (durable, survives a restart) and escalates once when it lasts too long.
async function holdReset(tx: Tx, account: { id: string; resetHoldSince: Date | null; resetHoldReason: string | null; resetHoldEscalatedAt: Date | null }, boundary: Date, reason: string, now: Date) {
  const escalate = !account.resetHoldEscalatedAt && now.getTime() - boundary.getTime() >= FUNDING_SETTLE_WAIT_MS;
  if (!account.resetHoldSince || account.resetHoldReason !== reason || escalate) {
    await tx.tradingAccount.update({
      where: { id: account.id },
      data: { resetHoldSince: account.resetHoldSince ?? now, resetHoldBoundary: boundary, resetHoldReason: reason, ...(escalate ? { resetHoldEscalatedAt: now } : {}) },
    });
  }
  if (escalate) {
    logger.error({ accountId: account.id, reason, boundary: boundary.toISOString() }, 'DAILY RESET HELD: closing-hour funding is unresolved, risk operations must review');
    await audit({ action: 'risk.reset_hold_escalated', entity: 'TradingAccount', entityId: account.id, metadata: { reason, boundary: boundary.toISOString(), escalatedAt: now.toISOString() } });
  }
}

// RK-02: an authorised risk operator accepts a documented exception for ONE held account (evidence is mandatory and stored in the audit log).
// The next reset run then finalises the reset with the evidence that exists. Funding that arrives later is booked normally, nothing is erased.
export async function approveResetHoldException(accountId: string, approvedBy: string, evidence: string, now: Date = new Date()): Promise<boolean> {
  if (!approvedBy.trim() || evidence.trim().length < 10) return false;
  return prisma.$transaction(async (tx) => {
    await lockAccountRow(tx, accountId);
    const account = await tx.tradingAccount.findUnique({ where: { id: accountId }, select: { resetHoldSince: true, resetHoldBoundary: true, resetHoldReason: true } });
    if (!account?.resetHoldSince) return false;
    await tx.tradingAccount.update({ where: { id: accountId }, data: { resetHoldApprovedBy: approvedBy, resetHoldApprovedAt: now } });
    await audit({ action: 'risk.reset_hold_exception_approved', entity: 'TradingAccount', entityId: accountId, metadata: { approvedBy, evidence, reason: account.resetHoldReason, boundary: account.resetHoldBoundary?.toISOString() ?? null } });
    return true;
  });
}

// Realized balance of the account at a UTC boundary, rebuilt from the append-only ledger (the last entry before the boundary).
// A late or repeated job therefore gets exactly the same value as an on-time one.
// B06: funding is assigned by its ECONOMIC hour, not by its commit time. A funding payment of an hour that ended at or before the
// boundary but was booked after the boundary (late rate, restart, retry) still belongs to the closing day, so it is added here.
async function realizedBalanceAt(tx: Tx, accountId: string, boundary: Date, fallback: Decimal): Promise<Decimal> {
  const last = await tx.ledgerEntry.findFirst({
    where: { accountId, createdAt: { lt: boundary } },
    orderBy: { createdAt: 'desc' },
    select: { balanceAfter: true },
  });
  const base = last ? toD(last.balanceAfter) : fallback;

  // Funding rows whose economic hour is the closing hour (hourStart <= boundary) and that were booked at or after the boundary
  const lateRows = await tx.fundingPayment.findMany({
    where: { accountId, hourStart: { lte: boundary }, appliedAt: { gte: boundary } },
    select: { id: true },
  });
  if (lateRows.length === 0) return base;
  const lateEntries = await tx.ledgerEntry.findMany({
    where: { accountId, type: 'FUNDING', refType: 'funding', refId: { in: lateRows.map((r: { id: string }) => r.id) }, createdAt: { gte: boundary } },
    select: { amount: true },
  });
  return lateEntries.reduce((sum: Decimal, e: { amount: unknown }) => sum.plus(toD(e.amount as never)), base);
}

// Snaps the "UTC day-start realized balance" of one account and stores the immutable daily snapshot (unique per account and
// UTC trading date). Safe to run twice or late: an existing snapshot for the date is never touched, and the balance comes from
// the ledger state at the boundary, not from the moment the job ran. Open positions are untouched (their PnL is not part of
// the realized balance).
async function resetOneAccount(accountId: string, boundary: Date, now: Date): Promise<boolean> {
  return prisma.$transaction(
    async (tx) => {
      await lockAccountRow(tx, accountId);
      const account = await tx.tradingAccount.findUnique({ where: { id: accountId }, include: { plan: true } });
      if (!account || account.status !== 'ACTIVE') return false;

      // Midnight ordering (CE-11, RK-01): 1) the closing-hour capture is complete (also explicit zero positions), 2) its funding is settled,
      // 3) the PRIOR day is judged with the OLD day-start floor, 4) only then the new realized balance is snapshotted and the day advances.
      // RK-02: unresolved closing-hour funding NEVER lets the reset finish. The account keeps its prior-day floor in a RESET_PENDING hold
      // (new exposure and payouts blocked, cancellation and risk-reducing orders allowed) until the funding is settled or an operator
      // approves a documented exception for this boundary.
      const approved = !!account.resetHoldApprovedAt && account.resetHoldBoundary?.getTime() === boundary.getTime();
      const holdReason = approved ? null : await closingHourHoldReason(tx, accountId, boundary);
      if (holdReason) {
        await holdReset(tx, account, boundary, holdReason, now);
        // The old day is still judged with the old floor and the liabilities that are already confirmed: a breach is never forgiven
        await enforceInTx(tx, accountId);
        return false;
      }
      if (approved) logger.warn({ accountId, boundary: boundary.toISOString(), approvedBy: account.resetHoldApprovedBy }, 'Daily reset continues under an approved hold exception');
      await enforceInTx(tx, accountId);
      const stillActive = await tx.tradingAccount.findUniqueOrThrow({ where: { id: accountId }, select: { status: true } });
      if (stillActive.status !== 'ACTIVE') return false;

      const tradingDate = tradingDateOf(boundary);
      const done = await tx.dailyRiskSnapshot.findUnique({ where: { accountId_tradingDate_kind: { accountId, tradingDate, kind: 'DAILY' } }, select: { id: true } });
      if (done) return false;

      const snapshot = await computeAccountSnapshot(tx, accountId);
      const dayStart = await realizedBalanceAt(tx, accountId, boundary, toD(account.startingBalance));
      const rules = rulesOf(account);
      const floors = computeFloors({
        startingBalance: toD(account.startingBalance),
        dayStartBalance: dayStart,
        dailyLossPct: rules.dailyLossPct,
        maxDrawdownPct: rules.maxDrawdownPct,
      });

      await tx.dailyRiskSnapshot.create({
        data: {
          accountId,
          tradingDate,
          kind: 'DAILY',
          startingBalance: account.startingBalance,
          dayStartBalance: dayStart.toFixed(),
          // Informational only (the floors use the realized balance): equity when the job ran
          dayStartEquity: snapshot.equity.toFixed(),
          dailyAllowance: floors.dailyAllowance.toFixed(),
          dailyFloor: floors.dailyFloor.toFixed(),
          staticFloor: floors.staticFloor.toFixed(),
        },
      });
      await tx.tradingAccount.update({
        where: { id: accountId },
        // The hold is cleared in the SAME transaction as the snapshot: the day advances exactly once
        data: {
          dayStartBalance: dayStart.toFixed(),
          dayStartEquity: snapshot.equity.toFixed(),
          lastDailyResetAt: now,
          resetHoldSince: null,
          resetHoldBoundary: null,
          resetHoldReason: null,
          resetHoldEscalatedAt: null,
          resetHoldApprovedBy: null,
          resetHoldApprovedAt: null,
        },
      });
      return true;
    },
    { timeout: 15_000 },
  );
}

// Resets the "start of day" reference values at 00:00 UTC (daily reset job, also run once at start-up to catch a missed reset).
// Only accounts that already existed at the boundary are reset: an account opened later today keeps its own day start.
export async function runDailyReset(now: Date = new Date()) {
  const boundary = latestResetBoundary(now, env.DAILY_RESET_UTC_HOUR);
  const due = await prisma.tradingAccount.findMany({
    where: {
      status: 'ACTIVE',
      createdAt: { lt: boundary },
      OR: [{ lastDailyResetAt: null }, { lastDailyResetAt: { lt: boundary } }],
    },
    select: { id: true },
  });

  let reset = 0;
  for (let i = 0; i < due.length; i += RESET_CHUNK) {
    const results = await Promise.all(
      due.slice(i, i + RESET_CHUNK).map(({ id }) =>
        resetOneAccount(id, boundary, now).catch((err) => {
          logger.error({ err, accountId: id }, 'Daily reset failed for one account');
          return false;
        }),
      ),
    );
    reset += results.filter(Boolean).length;
  }
  logger.info({ due: due.length, reset, boundary: boundary.toISOString() }, 'Daily reset completed');
}

// ----------------------------- payout rebase -----------------------------

// A payout moves gross profit out of the trading balance. At that single event the daily floor is rebased once, using the
// remaining balance as the new day-start reference: allowance = rate x max(StartingTP, remaining), floor = remaining - allowance.
// The static floor never changes and the payout is not a trading loss. Idempotent per payout id: a repeated call, an approval
// after a reservation, or a retry never rebases again. Call it inside the transaction that deducted the balance, after the
// ledger entry was posted. A rejected or failed payout does not call it (no second rebase).
export async function rebaseDailyFloorForPayout(tx: Tx, accountId: string, payoutId: string, now: Date = new Date()): Promise<boolean> {
  await lockAccountRow(tx, accountId);
  const kind = `PAYOUT_REBASE:${payoutId}`;
  const tradingDate = tradingDateOf(latestResetBoundary(now, env.DAILY_RESET_UTC_HOUR));

  const done = await tx.dailyRiskSnapshot.findFirst({ where: { accountId, kind }, select: { id: true } });
  if (done) return false;

  const account = await tx.tradingAccount.findUnique({ where: { id: accountId }, include: { plan: true } });
  if (!account) return false;

  const snapshot = await computeAccountSnapshot(tx, accountId);
  const rules = rulesOf(account);
  const floors = computeFloors({
    startingBalance: toD(account.startingBalance),
    dayStartBalance: snapshot.balance,
    dailyLossPct: rules.dailyLossPct,
    maxDrawdownPct: rules.maxDrawdownPct,
  });

  await tx.dailyRiskSnapshot.create({
    data: {
      accountId,
      tradingDate,
      kind,
      payoutId,
      startingBalance: account.startingBalance,
      dayStartBalance: snapshot.balance.toFixed(),
      dayStartEquity: snapshot.equity.toFixed(),
      dailyAllowance: floors.dailyAllowance.toFixed(),
      dailyFloor: floors.dailyFloor.toFixed(),
      staticFloor: floors.staticFloor.toFixed(),
    },
  });
  await tx.tradingAccount.update({ where: { id: accountId }, data: { dayStartBalance: snapshot.balance.toFixed() } });
  await audit(
    { action: 'risk.floor_rebased', entity: 'TradingAccount', entityId: accountId, metadata: { payoutId, dayStartBalance: snapshot.balance.toString(), dailyFloor: floors.dailyFloor.toString(), staticFloor: floors.staticFloor.toString() } },
    tx,
  );
  return true;
}

// ----------------------------- risk event history -----------------------------

// Paginated risk and breach history of one account (newest first). `before` is the createdAt of the last item of the previous page.
export async function listRiskEvents(accountId: string, opts: { limit: number; before?: Date }) {
  const rows = await prisma.riskEvent.findMany({
    where: { accountId, createdAt: opts.before ? { lt: opts.before } : undefined },
    orderBy: { createdAt: 'desc' },
    take: opts.limit + 1,
    select: { id: true, type: true, details: true, createdAt: true },
  });
  const hasMore = rows.length > opts.limit;
  const items = rows.slice(0, opts.limit);
  return { items, nextBefore: hasMore ? items[items.length - 1].createdAt.toISOString() : null };
}

// ----------------------------- risk status -----------------------------

// Live risk and performance view of one account (GET /trading/accounts/:accountId/risk).
// Everything is computed by the server from the ledger state and the live marks.
export async function getRiskStatus(accountId: string) {
  const account = await prisma.tradingAccount.findUniqueOrThrow({ where: { id: accountId }, include: { plan: true } });
  const snapshot = await prisma.$transaction((tx) => computeAccountSnapshot(tx, accountId));
  const exitFees = await estimateExitFees(prisma, snapshot);
  const r = evaluateRisk(riskInputOf(account, snapshot.equity, exitFees));
  const rules = rulesOf(account);
  // Evaluation progress uses the ELIGIBLE closed net (closed PnL - booked fees + min(0, net funding)) plus floating PnL minus the exit fees
  const eligible = await eligibleNetOf(prisma, accountId);
  const eligibleProjected = eligible.net.plus(snapshot.unrealizedPnl).minus(exitFees);
  // OFFICIAL progress (B05): clamped ELIGIBLE CLOSED net / target. Floating PnL, exit fees and positive funding never count here.
  const targetProgressPct = r.targetEnabled && r.profitTarget.gt(0) ? Decimal.min(100, Decimal.max(0, eligible.net.div(r.profitTarget).mul(100))) : new Decimal(0);
  // PROJECTED progress is informational only (closed net + floating PnL - estimated exit fees). It never decides a pass.
  const projectedProgressPct = r.targetEnabled && r.profitTarget.gt(0) ? Decimal.min(100, Decimal.max(0, eligibleProjected.div(r.profitTarget).mul(100))) : new Decimal(0);
  const usage = riskUsage({ dailyLoss: r.dailyLoss, dailyAllowance: r.dailyAllowance, drawdown: r.drawdown, drawdownLimit: r.drawdownLimit });

  const [totals, wins, losses, tradingDays] = await Promise.all([
    prisma.fill.aggregate({ where: { accountId }, _sum: { realizedPnl: true, fee: true }, _count: { _all: true } }),
    prisma.fill.count({ where: { accountId, realizedPnl: { gt: 0 } } }),
    prisma.fill.count({ where: { accountId, realizedPnl: { lt: 0 } } }),
    countTradingDays(prisma, accountId),
  ]);
  const breachEvent = account.status === 'BREACHED' || account.status === 'DISABLED' ? await latestBreachEvent(accountId) : null;
  const breachReview = breachEvent ? await prisma.breachReview.findUnique({ where: { riskEventId: breachEvent.id }, select: { id: true, status: true, requestedAt: true } }) : null;
  const realized = toD(totals._sum.realizedPnl ?? 0);
  const fees = toD(totals._sum.fee ?? 0);
  const closes = wins + losses;

  return {
    accountId,
    stage: account.stage,
    status: account.status,
    statusReason: account.statusReason,
    asOf: new Date().toISOString(),
    // Rule version of the plan this account was bought with (a later plan change never touches it)
    ruleVersion: rules.ruleVersion,
    // Set after a daily / static breach: when, why, and until when a technical review can be requested
    breach: breachEvent
      ? {
        eventId: breachEvent.id,
        type: breachEvent.type,
        at: breachEvent.createdAt.toISOString(),
        reviewDeadline: reviewDeadlineOf(breachEvent.createdAt).toISOString(),
        review: breachReview,
      }
      : null,
    // False while a mark of an open position is stale: the account is then not evaluated (no breach, no pass)
    feedHealthy: marksFresh(snapshot),
    startingBalance: toD(account.startingBalance).toString(),
    balance: snapshot.balance.toString(),
    equity: snapshot.equity.toString(),
    unrealizedPnl: snapshot.unrealizedPnl.toString(),
    dailyLoss: {
      ratePct: rules.dailyLossPct.toString(),
      dayStartBalance: toD(account.dayStartBalance).toString(),
      allowance: r.dailyAllowance.toString(),
      floor: r.dailyFloor.toString(),
      room: r.dailyRoom.toString(),
      lossToday: r.dailyLoss.toString(),
      lastResetAt: account.lastDailyResetAt ? account.lastDailyResetAt.toISOString() : null,
    },
    staticDrawdown: {
      ratePct: rules.maxDrawdownPct.toString(),
      limit: r.drawdownLimit.toString(),
      floor: r.staticFloor.toString(),
      room: r.staticRoom.toString(),
      loss: r.drawdown.toString(),
    },
    // The account fails when the equity reaches the effective floor (the higher of the two floors)
    effectiveFloor: r.effectiveFloor.toString(),
    bindingRule: r.bindingRule,
    riskRoom: r.riskRoom.toString(),
    // How much of the daily and static loss allowances is used (0 to 100) and the level of it:
    // SAFE, CAUTION (50), WARNING (75), CRITICAL (90) or BREACHED (100, the equity reached a floor)
    usage: {
      level: usage.level,
      usedPct: usage.usedPct.toFixed(2),
      dailyUsedPct: usage.dailyUsedPct.toFixed(2),
      staticUsedPct: usage.staticUsedPct.toFixed(2),
      bindingRule: usage.binding,
    },
    profitTarget: {
      enabled: r.targetEnabled,
      ratePct: rules.profitTargetPct.toString(),
      targetProfit: r.profitTarget.toString(),
      targetBalance: r.targetBalance.toString(),
      profit: r.profit.toString(),
      estimatedExitFees: exitFees.toString(),
      // Starting balance + projected eligible net (floating PnL and positive funding are not eligible closed profit)
      netProjected: rules.startingBalance.plus(eligibleProjected).toString(),
      progressPct: targetProgressPct.toFixed(2),
      // Informational projection (floating PnL and estimated exit fees included), kept separate from the official progress
      projectedProgressPct: projectedProgressPct.toFixed(2),
      // Remaining official target: based on the eligible closed net only
      remaining: Decimal.max(0, r.profitTarget.minus(eligible.net)).toString(),
      projectedRemaining: Decimal.max(0, r.profitTarget.minus(eligibleProjected)).toString(),
      // Evaluation-only eligible closed net trading result (closed PnL - booked fees + min(0, net booked funding))
      eligibleClosedNet: eligible.net.toString(),
      closedRealizedPnl: eligible.closedPnl.toString(),
      bookedTradeFees: eligible.fees.toString(),
      netBookedFunding: eligible.netFunding.toString(),
      // V5.1: there is no minimum number of trading days. The field stays for older clients and is always 0.
      minTradingDays: 0,
      tradingDays,
    },
    exposure: {
      gross: snapshot.grossExposure.toString(),
      limit: snapshot.grossExposureLimit.toString(),
      multiple: snapshot.grossExposureMultiple,
      overCap: snapshot.overCap,
    },
    margin: {
      used: snapshot.marginUsed.toString(),
      reserved: snapshot.reservedMargin.toString(),
      free: snapshot.freeMargin.toString(),
      liabilities: snapshot.liabilities.toString(),
      holds: snapshot.holds.toString(),
      available: snapshot.availableMargin.toString(),
      maintenance: snapshot.maintenanceMargin.toString(),
    },
    // Performance counts fills: a "close" is a fill that realized a profit or a loss
    performance: {
      fills: totals._count._all,
      realizedPnl: realized.toString(),
      fees: fees.toString(),
      netRealizedPnl: realized.minus(fees).toString(),
      winningCloses: wins,
      losingCloses: losses,
      winRatePct: closes > 0 ? new Decimal(wins).div(closes).mul(100).toFixed(2) : null,
      tradingDays,
    },
  };
}

// ----------------------------- performance report -----------------------------

// Newest fills used for the statistics. Older fills are left out (and flagged in the result), so one request stays cheap.
const PERFORMANCE_FILL_CAP = 5000;

// Trading performance of one account (GET /trading/accounts/:accountId/performance): win rate, profit factor, payoff,
// expectancy, streaks, daily net result and the realized drawdown. Every figure is computed from the fills, net of fees.
export async function getPerformanceReport(accountId: string) {
  const account = await prisma.tradingAccount.findUniqueOrThrow({ where: { id: accountId }, select: { stage: true, status: true, startingBalance: true } });
  const [rows, totalFills] = await Promise.all([
    prisma.fill.findMany({ where: { accountId }, orderBy: { createdAt: 'desc' }, take: PERFORMANCE_FILL_CAP, select: { createdAt: true, realizedPnl: true, fee: true } }),
    prisma.fill.count({ where: { accountId } }),
  ]);
  // Oldest first, so the streaks and the cumulative result follow the real order of the trades
  const points = rows.reverse().map((f) => ({ at: f.createdAt.getTime(), realizedPnl: toD(f.realizedPnl), fee: toD(f.fee) }));
  const metrics = computePerformanceMetrics(points, toD(account.startingBalance));

  return {
    accountId,
    stage: account.stage,
    status: account.status,
    asOf: new Date().toISOString(),
    // Fills used. When truncated is true the figures cover the newest fills only (the cumulative and drawdown figures start there).
    sampledFills: points.length,
    totalFills,
    truncated: totalFills > points.length,
    ...metrics,
  };
}