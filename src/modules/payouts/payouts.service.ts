import { Prisma, type Payout } from '@prisma/client';
import { EXPLORER_TX_URL } from '../../config/constants';
import { prisma } from '../../config/prisma';
import { ApiError } from '../../utils/api-error';
import { sha256 } from '../../utils/crypto';
import { Decimal, toD, ZERO } from '../../utils/decimal';
import { emailTemplates, sendEmail } from '../../services/email.service';
import { audit } from '../audit/audit.service';
import { postLedgerEntry } from '../ledger/ledger.service';
import { evaluateAccount, eligibleNetOf, rebaseDailyFloorForPayout } from '../risk/risk.service';
import { recordAccountEvent } from '../trading/account-events';
import { accountRecoveryGate, durableReadinessVerdict } from '../risk/readiness';
import { verifyUsdcTransfer } from './chain-verify';
import { getSetting } from '../settings/settings.service';

// Profit the trader may still request (trader net share). V5.1: a request RESERVES the full gross distribution from the balance at
// once, so the balance is already net of every reserved request. Older requests without a reservation are still subtracted.
export async function getPayoutEligibility(userId: string, accountId: string) {
  const account = await prisma.tradingAccount.findUnique({ where: { id: accountId } });
  if (!account || account.userId !== userId) throw ApiError.notFound('Account not found');

  const config = await getSetting('payout');
  const profit = Decimal.max(ZERO, toD(account.balance).minus(toD(account.startingBalance)));
  const openRequests = await prisma.payout.findMany({
    where: { accountId, status: { in: ['REQUESTED', 'APPROVED', 'SENT'] }, reservedAt: null },
  });
  const locked = openRequests.reduce((s, p) => s.plus(toD(p.amount)), ZERO);
  const available = Decimal.max(ZERO, profit.mul(config.profitSplitPct).div(100).minus(locked));

  const eligible = account.stage === 'FUNDED' && account.status === 'ACTIVE';
  return { eligible, available, minPayout: toD(config.minPayoutUsd), networks: config.supportedNetworks, account, config };
}

const FIRM_LOCK_ORDER = (userId: string) => Prisma.sql`SELECT id FROM "TradingAccount" WHERE "userId" = ${userId}::uuid ORDER BY id FOR UPDATE`;

// Payout request (Risk V5.1 RE-20 / RE-21, Calculation V5.1 CE-13). In ONE transaction under the trader's account row locks:
//   funded and ACTIVE, all positions flat, funding settled, no pending request, 24 h account cooldown after a completed payout,
//   trader-wide rolling 24 h net cap, minimum net amount, Instant first-payout skill gate (>= 1 percent eligible closed net,
//   first gross <= 5 percent of S). Then the FULL gross distribution is reserved ONCE (ledger debit), the daily floor is rebased
//   ONCE, and amount = the trader share (gross x saved split). Rejection restores the gross once. Confirmation never debits again.
export async function requestPayout(
  userId: string,
  input: { accountId: string; amount: Decimal; asset: string; network: string; walletAddress: string },
) {
  const info = await getPayoutEligibility(userId, input.accountId);
  if (!info.eligible) throw ApiError.unprocessable('NOT_ELIGIBLE', 'Only active funded accounts can request payouts');
  if (!(info.networks as readonly string[]).includes(input.network)) {
    throw ApiError.unprocessable('NETWORK_NOT_SUPPORTED', 'This network is not supported');
  }
  if (input.network === 'ARBITRUM' && (input.asset !== 'USDC' || !/^0x[0-9a-fA-F]{40}$/.test(input.walletAddress))) {
    throw ApiError.unprocessable('INVALID_WALLET', 'Arbitrum One payouts are native USDC to a 0x address');
  }
  if (input.amount.lt(info.minPayout)) {
    throw ApiError.unprocessable('BELOW_MINIMUM', `Minimum payout is ${info.minPayout.toString()}`);
  }
  if (input.amount.gt(info.available)) {
    throw ApiError.unprocessable('EXCEEDS_AVAILABLE', `Available for payout: ${info.available.toString()}`);
  }
  const config = info.config;
  const split = new Decimal(config.profitSplitPct).div(100);
  const gross = input.amount.div(split).toDecimalPlaces(6, Decimal.ROUND_HALF_UP);
  const firm = gross.minus(input.amount);

  const payout = await prisma.$transaction(
    async (tx) => {
      // Lock every account of the trader (fixed order): the rolling cap and the cooldown cannot be raced from two accounts
      await tx.$queryRaw(FIRM_LOCK_ORDER(userId));
      const account = await tx.tradingAccount.findUniqueOrThrow({ where: { id: input.accountId } });
      if (account.stage !== 'FUNDED' || account.status !== 'ACTIVE') throw ApiError.unprocessable('NOT_ELIGIBLE', 'Only active funded accounts can request payouts');
      // RK-03: fail closed. A payout needs the durable READY record (generation, owner lease, expiry) and an account without unresolved funding
      const durable = await durableReadinessVerdict(tx);
      if (!durable.ok) throw ApiError.unprocessable('PAYOUTS_NOT_READY', 'Payouts are temporarily unavailable while the system recovers');
      if (await accountRecoveryGate(tx, account.id)) throw ApiError.unprocessable('FUNDING_UNSETTLED', 'Funding is still being settled, try again shortly');
      // RK-02: no payout decision while the daily reset of this account waits for closing-hour funding
      if (account.resetHoldSince) throw ApiError.unprocessable('RESET_PENDING', 'The daily reset of this account is still in progress, try again shortly');

      // Positions flat, funding settled
      const open = await tx.position.count({ where: { accountId: account.id, size: { gt: 0 } } });
      if (open > 0) throw ApiError.unprocessable('POSITIONS_OPEN', 'Close all positions before requesting a payout');
      const unsettled = await tx.fundingPayment.count({ where: { accountId: account.id, appliedAt: null } });
      if (unsettled > 0) throw ApiError.unprocessable('FUNDING_UNSETTLED', 'Funding is still being settled, try again shortly');

      // No duplicate pending request, 24 h cooldown after a completed payout
      const pending = await tx.payout.count({ where: { accountId: account.id, status: { in: ['REQUESTED', 'APPROVED', 'SENT'] } } });
      if (pending > 0) throw ApiError.unprocessable('PAYOUT_PENDING_EXISTS', 'A payout request of this account is already in progress');
      const since = new Date(Date.now() - config.cooldownHours * 3_600_000);
      const recent = await tx.payout.findFirst({ where: { accountId: account.id, status: 'CONFIRMED', updatedAt: { gte: since } }, select: { id: true } });
      if (recent) throw ApiError.unprocessable('PAYOUT_COOLDOWN', `One completed payout per account per ${config.cooldownHours} hours`);

      // Trader-wide rolling net cap (all accounts)
      const rolling = await tx.payout.findMany({ where: { userId, status: { in: ['REQUESTED', 'APPROVED', 'SENT', 'CONFIRMED'] }, createdAt: { gte: new Date(Date.now() - 24 * 3_600_000) } }, select: { amount: true } });
      const rollingNet = rolling.reduce((sum, p) => sum.plus(toD(p.amount)), ZERO);
      if (rollingNet.plus(input.amount).gt(toD(config.traderRollingCapUsd))) {
        throw ApiError.unprocessable('ROLLING_CAP_EXCEEDED', `At most ${config.traderRollingCapUsd} USD net can be paid out in 24 hours across all your accounts`);
      }

      // Instant (directly funded) first payout skill gate
      const startingBalance = toD(account.startingBalance);
      const isInstant = !account.sourceAccountId;
      if (isInstant) {
        const prior = await tx.payout.count({ where: { accountId: account.id, status: { in: ['REQUESTED', 'APPROVED', 'SENT', 'CONFIRMED'] } } });
        if (prior === 0) {
          const eligible = await eligibleNetOf(tx, account.id);
          if (eligible.net.lt(startingBalance.mul(config.instantFirstMinProfitPct).div(100))) {
            throw ApiError.unprocessable('FIRST_PAYOUT_NOT_QUALIFIED', `The first payout needs at least ${config.instantFirstMinProfitPct} percent eligible closed net trading profit`);
          }
          if (gross.gt(startingBalance.mul(config.instantFirstMaxGrossPct).div(100))) {
            throw ApiError.unprocessable('FIRST_PAYOUT_CAP', `The first gross distribution is limited to ${config.instantFirstMaxGrossPct} percent of the Starting Trading Power`);
          }
        }
      }

      // The gross must be covered by settled profit above the Starting Trading Power
      if (gross.gt(Decimal.max(ZERO, toD(account.balance).minus(startingBalance)))) {
        throw ApiError.unprocessable('EXCEEDS_AVAILABLE', 'The gross distribution exceeds the settled profit');
      }

      const created = await tx.payout.create({
        data: {
          userId,
          accountId: account.id,
          amount: input.amount.toFixed(),
          grossAmount: gross.toFixed(),
          traderShare: input.amount.toFixed(),
          firmShare: firm.toFixed(),
          splitPct: new Decimal(config.profitSplitPct).toFixed(),
          reservedAt: new Date(),
          asset: input.asset,
          network: input.network,
          walletAddress: input.walletAddress,
        },
      });
      // Reserve the full gross ONCE, then rebase the daily floor ONCE (the payout is not a trading loss, the static floor is fixed)
      await postLedgerEntry(tx, {
        accountId: account.id,
        type: 'PAYOUT',
        amount: gross.negated(),
        refType: 'payout',
        refId: created.id,
        idempotencyKey: `payout:${created.id}:reserve`,
        description: `Payout reservation (gross ${gross.toFixed(6)}, trader ${input.amount.toFixed(6)}, firm ${firm.toFixed(6)})`,
      });
      await rebaseDailyFloorForPayout(tx, account.id, created.id);
      await recordAccountEvent(tx, account.id, 'PAYOUT', { payoutId: created.id, status: 'REQUESTED', gross: gross.toFixed(6), traderShare: input.amount.toFixed(6) });
      return created;
    },
    { timeout: 15_000 },
  );
  // The reservation moved the balance: verify the risk state before trading resumes
  await evaluateAccount(input.accountId).catch(() => undefined);
  return payout;
}

export const listMyPayouts = (userId: string) =>
  prisma.payout.findMany({ where: { userId }, orderBy: { createdAt: 'desc' } });

// Public payout feed: confirmed payouts only, with a privacy-safe trader id.
export async function listPublicPayouts(limit = 50) {
  const rows = await prisma.payout.findMany({
    where: { status: 'CONFIRMED' },
    orderBy: { updatedAt: 'desc' },
    take: limit,
  });
  return rows.map((p) => ({
    trader: `TR-${sha256(p.userId).slice(0, 6).toUpperCase()}`,
    date: p.updatedAt,
    asset: p.asset,
    network: p.network,
    amount: p.amount.toString(),
    status: p.status,
    explorerUrl: p.explorerUrl,
  }));
}

// ------------------------------ Admin ---------------------------------

export const listPayoutsForAdmin = (status?: Payout['status']) =>
  prisma.payout.findMany({
    where: status ? { status } : undefined,
    include: { user: { select: { email: true } } },
    orderBy: { createdAt: 'desc' },
    take: 200,
  });

async function loadPayout(id: string) {
  const payout = await prisma.payout.findUnique({ where: { id }, include: { user: true } });
  if (!payout) throw ApiError.notFound('Payout not found');
  return payout;
}

// Approving: since V5.1 the gross was already reserved when the payout was requested, so approval NEVER debits again.
// A request created before the reservation existed (reservedAt null) is debited and rebased here, once, as before.
export async function approvePayout(id: string, adminId: string) {
  const payout = await loadPayout(id);
  if (payout.status !== 'REQUESTED') throw ApiError.conflict('Only requested payouts can be approved');

  await prisma.$transaction(async (tx) => {
    // RK-03: approval is a payout decision too: the durable readiness and the account funding state must prove a safe system
    if (!(await durableReadinessVerdict(tx)).ok) throw ApiError.unprocessable('PAYOUTS_NOT_READY', 'Payouts are temporarily unavailable while the system recovers');
    if (await accountRecoveryGate(tx, payout.accountId)) throw ApiError.unprocessable('FUNDING_UNSETTLED', 'Funding of this account is not fully resolved');
    await tx.payout.update({
      where: { id },
      data: { status: 'APPROVED', reviewedById: adminId, reviewedAt: new Date() },
    });
    if (!payout.reservedAt) {
      await postLedgerEntry(tx, {
        accountId: payout.accountId,
        type: 'PAYOUT',
        amount: toD(payout.amount).negated(),
        refType: 'payout',
        refId: id,
        idempotencyKey: `payout:${id}:debit`,
      });
      await rebaseDailyFloorForPayout(tx, payout.accountId, id);
    }
    await audit({ actorId: adminId, action: 'payout.approved', entity: 'Payout', entityId: id }, tx);
  });
  await sendEmail({ to: payout.user.email, ...emailTemplates.payoutUpdate('APPROVED', payout.amount.toString()) });
}

// Rejecting restores the reserved gross ONCE (unique ledger key) and does not rebase again. The risk state is verified afterwards.
export async function rejectPayout(id: string, adminId: string, reason: string) {
  const payout = await loadPayout(id);
  if (payout.status !== 'REQUESTED') throw ApiError.conflict('Only requested payouts can be rejected');

  await prisma.$transaction(async (tx) => {
    await tx.payout.update({
      where: { id },
      data: { status: 'REJECTED', rejectReason: reason, reviewedById: adminId, reviewedAt: new Date(), restoredAt: payout.reservedAt ? new Date() : null },
    });
    if (payout.reservedAt && !payout.restoredAt) {
      await postLedgerEntry(tx, {
        accountId: payout.accountId,
        type: 'ADJUSTMENT',
        amount: toD(payout.grossAmount ?? payout.amount),
        refType: 'payout',
        refId: id,
        idempotencyKey: `payout:${id}:restore`,
        description: 'Payout rejected: reserved gross restored',
      });
      await recordAccountEvent(tx, payout.accountId, 'PAYOUT', { payoutId: id, status: 'REJECTED', restored: toD(payout.grossAmount ?? payout.amount).toFixed(6) });
    }
    await audit({ actorId: adminId, action: 'payout.rejected', entity: 'Payout', entityId: id, metadata: { reason } }, tx);
  });
  await evaluateAccount(payout.accountId).catch(() => undefined);
  await sendEmail({ to: payout.user.email, ...emailTemplates.payoutUpdate('REJECTED', payout.amount.toString()) });
}

// The real crypto transfer is done outside (manual / Plisio payout / wallet).
// The admin saves the transaction hash here as proof.
export async function markPayoutSent(id: string, adminId: string, txHash: string) {
  const payout = await loadPayout(id);
  if (payout.status !== 'APPROVED') throw ApiError.conflict('Only approved payouts can be marked as sent');

  if (payout.network === 'ARBITRUM' && !/^0x[0-9a-fA-F]{64}$/.test(txHash)) throw ApiError.unprocessable('INVALID_TX_HASH', 'An Arbitrum transaction hash is 0x followed by 64 hex characters');
  const explorerBase = EXPLORER_TX_URL[payout.network];
  await prisma.payout.update({
    where: { id },
    data: { status: 'SENT', txHash, explorerUrl: explorerBase ? `${explorerBase}${txHash}` : null },
  });
  await audit({ actorId: adminId, action: 'payout.sent', entity: 'Payout', entityId: id, metadata: { txHash } });
}

// Confirmation. Arbitrum One payouts are verified ON-CHAIN first (successful native USDC transfer to the trader wallet for the exact
// net amount with enough confirmations). It never touches the virtual trading balance: the gross was reserved at the request.
export async function confirmPayout(id: string, adminId: string) {
  const payout = await loadPayout(id);
  if (payout.status !== 'SENT') throw ApiError.conflict('Only sent payouts can be confirmed');

  let chain: { chainId: number; token: string; confirmations: number } | null = null;
  if (payout.network === 'ARBITRUM') {
    if (!payout.txHash) throw ApiError.unprocessable('INVALID_TX_HASH', 'No transaction hash saved');
    const check = await verifyUsdcTransfer({ txHash: payout.txHash, toAddress: payout.walletAddress, netAmount: toD(payout.traderShare ?? payout.amount) });
    if (!check.ok) throw ApiError.unprocessable(check.code, check.message, { confirmations: check.confirmations ?? null });
    chain = { chainId: check.chainId, token: check.token, confirmations: check.confirmations };
  }

  await prisma.$transaction(async (tx) => {
    await tx.payout.update({
      where: { id },
      data: { status: 'CONFIRMED', ...(chain ? { chainId: chain.chainId, tokenAddress: chain.token, confirmations: chain.confirmations, verifiedAt: new Date() } : {}) },
    });
    await recordAccountEvent(tx, payout.accountId, 'PAYOUT', { payoutId: id, status: 'CONFIRMED' });
    await audit({ actorId: adminId, action: 'payout.confirmed', entity: 'Payout', entityId: id, metadata: chain ? { ...chain } : undefined }, tx);
  });
  await sendEmail({ to: payout.user.email, ...emailTemplates.payoutUpdate('CONFIRMED', payout.amount.toString()) });
}