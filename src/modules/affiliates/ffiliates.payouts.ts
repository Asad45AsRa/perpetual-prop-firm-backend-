import type { AffiliatePayout, AffiliatePayoutStatus, Prisma } from '@prisma/client';
import { EXPLORER_TX_URL } from '../../config/constants';
import { prisma } from '../../config/prisma';
import { ApiError } from '../../utils/api-error';
import { toD, ZERO } from '../../utils/decimal';
import { emailTemplates, sendEmail } from '../../services/email.service';
import { audit } from '../audit/audit.service';
import { getSetting } from '../settings/settings.service';
import { AFFILIATE_HREF, assertActive, ensureProfile, getAffiliateConfig, getBalances, notify, releaseDueCommissions } from './affiliates.service';
import { isValidBscAddress, isValidBscTxHash, money, payoutDisplayStatus, walletCooldownEnd } from './affiliates.rules';

// Affiliate withdrawals. Money flow:
//   commission PENDING (hold period) -> APPROVED (withdrawable) -> part of a withdrawal request (payoutId set)
//   -> admin approves the request -> admin sends USDC (BNB Smart Chain) and saves the transaction hash -> request PAID, commissions PAID.
// A rejected request frees its commissions again.

const ASSET = 'USDC';
const NETWORK = 'BEP20';
const METHOD = 'USDC · BSC';

const shorten = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;

// -------------------------------- Affiliate side --------------------------------

export async function getPayoutSummary(userId: string) {
  await releaseDueCommissions(prisma, userId);
  const [config, profile, balances, kill] = await Promise.all([getAffiliateConfig(), ensureProfile(prisma, userId), getBalances(prisma, userId), getSetting('killSwitches')]);
  const cooldownEnd = walletCooldownEnd(profile.walletUpdatedAt, config.walletChangeCooldownHours);

  let blockedReason: string | null = null;
  if (profile.status !== 'ACTIVE') blockedReason = 'ACCOUNT_SUSPENDED';
  else if (kill.pausePayouts) blockedReason = 'PAYOUTS_PAUSED';
  else if (!profile.payoutWallet) blockedReason = 'NO_WALLET';
  else if (cooldownEnd) blockedReason = 'WALLET_COOLDOWN';
  else if (balances.available.lt(config.minPayoutUsd)) blockedReason = 'BELOW_MINIMUM';

  return {
    available: money(balances.available),
    minimum: money(config.minPayoutUsd),
    pendingApproval: money(balances.pendingApproval),
    inHold: money(balances.inHold),
    paidToDate: money(balances.paidToDate),
    asset: ASSET,
    network: NETWORK,
    wallet: profile.payoutWallet,
    walletShort: profile.payoutWallet ? shorten(profile.payoutWallet) : null,
    walletUpdatedAt: profile.walletUpdatedAt?.toISOString() ?? null,
    withdrawalsBlockedUntil: cooldownEnd?.toISOString() ?? null,
    canWithdraw: blockedReason === null,
    blockedReason,
  };
}

const view = (p: AffiliatePayout) => ({
  id: p.id,
  date: p.createdAt.toISOString(),
  method: METHOD,
  status: payoutDisplayStatus(p.status),
  rawStatus: p.status,
  amount: money(p.amount),
  txHash: p.txHash,
  explorerUrl: p.explorerUrl,
  rejectReason: p.status === 'REJECTED' ? p.rejectReason : null,
});

/** Payout history. status: all | paid | pending (waiting or approved) | rejected. */
export async function listMyPayouts(userId: string, opts: { status?: string; page: number; pageSize: number }) {
  const s = (opts.status ?? 'all').toLowerCase();
  const where: Prisma.AffiliatePayoutWhereInput = {
    affiliateUserId: userId,
    ...(s === 'paid' ? { status: 'PAID' } : s === 'pending' ? { status: { in: ['PENDING', 'APPROVED'] } } : s === 'rejected' ? { status: 'REJECTED' } : {}),
  };
  const [rows, total] = await Promise.all([
    prisma.affiliatePayout.findMany({ where, orderBy: [{ createdAt: 'desc' }, { id: 'asc' }], skip: (opts.page - 1) * opts.pageSize, take: opts.pageSize }),
    prisma.affiliatePayout.count({ where }),
  ]);
  return { items: rows.map(view), total, page: opts.page, pageSize: opts.pageSize };
}

// Saves the BNB Smart Chain (BEP-20) address that receives USDC. A change blocks withdrawals for a cooldown (setting
// walletChangeCooldownHours), so a stolen session cannot swap the wallet and withdraw in the same minute. The owner gets an e-mail.
export async function saveWallet(userId: string, address: string) {
  const profile = await ensureProfile(prisma, userId);
  assertActive(profile);
  const wallet = address.trim();
  if (!isValidBscAddress(wallet)) throw ApiError.unprocessable('INVALID_WALLET', 'Enter a valid BSC address (0x followed by 40 characters)');
  if (profile.payoutWallet?.toLowerCase() === wallet.toLowerCase()) return getPayoutSummary(userId);

  const config = await getAffiliateConfig();
  const now = new Date();
  await prisma.affiliateProfile.update({ where: { userId }, data: { payoutWallet: wallet, walletUpdatedAt: now } });
  await audit({ actorId: userId, action: 'affiliate.wallet_changed', entity: 'Affiliate', entityId: userId, metadata: { from: profile.payoutWallet ? shorten(profile.payoutWallet) : null, to: shorten(wallet) } });

  if (profile.payoutWallet) {
    const user = await prisma.user.findUniqueOrThrow({ where: { id: userId }, select: { email: true } });
    await sendEmail({
      to: user.email,
      subject: 'Your affiliate payout wallet was changed',
      html: `<p>The payout wallet of your Perpeye affiliate account was changed to <b>${shorten(wallet)}</b>.</p><p>Withdrawals are paused for ${config.walletChangeCooldownHours} hours after a change. If this was not you, sign out of all devices and contact support.</p>`,
    });
  }
  return getPayoutSummary(userId);
}

// "Request Withdrawal": takes every withdrawable commission at this moment into one request for the saved wallet.
export async function requestWithdrawal(userId: string) {
  const config = await getAffiliateConfig();
  const kill = await getSetting('killSwitches');
  if (kill.pausePayouts) throw ApiError.unprocessable('PAYOUTS_PAUSED', 'Payouts are paused for a moment. Try again later.');
  await ensureProfile(prisma, userId);

  const payout = await prisma.$transaction(
    async (tx) => {
      // One withdrawal at a time per affiliate
      await tx.$queryRaw`SELECT id FROM "AffiliateProfile" WHERE "userId" = ${userId}::uuid FOR UPDATE`;
      const profile = await tx.affiliateProfile.findUniqueOrThrow({ where: { userId } });
      assertActive(profile);
      if (!profile.payoutWallet) throw ApiError.unprocessable('NO_WALLET', 'Save your BNB Smart Chain wallet address first');
      const cooldownEnd = walletCooldownEnd(profile.walletUpdatedAt, config.walletChangeCooldownHours);
      if (cooldownEnd) {
        throw ApiError.unprocessable('WALLET_COOLDOWN', 'Withdrawals are paused for a while after the wallet was changed', { until: cooldownEnd.toISOString() });
      }

      await releaseDueCommissions(tx, userId);
      const rows = await tx.commission.findMany({ where: { affiliateUserId: userId, status: 'APPROVED', payoutId: null }, select: { id: true, amount: true, holdUntil: true } });
      const total = rows.reduce((s, r) => s.plus(toD(r.amount)), ZERO);
      if (rows.length === 0 || total.lt(config.minPayoutUsd)) {
        throw ApiError.unprocessable('BELOW_MINIMUM', `You can withdraw once you have at least $${money(config.minPayoutUsd)} available`, { available: money(total), minimum: money(config.minPayoutUsd) });
      }

      const now = new Date();
      const holdUntil = rows.reduce<Date>((latest, r) => (r.holdUntil && r.holdUntil > latest ? r.holdUntil : latest), now);
      const created = await tx.affiliatePayout.create({
        data: { affiliateUserId: userId, amount: total.toFixed(), asset: ASSET, network: NETWORK, walletAddress: profile.payoutWallet, holdUntil },
      });
      // Exactly the commissions that were summed: if one changed in the meantime (admin rejected it), nothing is saved
      const linked = await tx.commission.updateMany({ where: { id: { in: rows.map((r) => r.id) }, status: 'APPROVED', payoutId: null }, data: { payoutId: created.id } });
      if (linked.count !== rows.length) throw ApiError.conflict('Your balance changed while the request was created. Try again.');

      await notify(tx, userId, { type: 'payouts', title: 'Withdrawal requested', body: `Your withdrawal of $${money(total)} is waiting for approval.`, href: AFFILIATE_HREF.payouts });
      await audit({ actorId: userId, action: 'affiliate.payout_requested', entity: 'AffiliatePayout', entityId: created.id, metadata: { amount: total.toFixed(), commissions: rows.length, wallet: shorten(profile.payoutWallet) } }, tx);
      return created;
    },
    { timeout: 15_000 },
  );

  return { payout: view(payout), summary: await getPayoutSummary(userId) };
}

// ------------------------------------ Admin ------------------------------------

export const adminPayoutView = (p: AffiliatePayout & { affiliate?: { email: string; username: string | null; affiliateProfile: { name: string | null } | null } }) => ({
  id: p.id,
  affiliateId: p.affiliateUserId,
  affiliateName: p.affiliate ? (p.affiliate.affiliateProfile?.name ?? p.affiliate.username ?? p.affiliate.email.split('@')[0]) : undefined,
  affiliateEmail: p.affiliate?.email,
  amount: Number(money(p.amount)),
  asset: p.asset,
  network: p.network,
  wallet: p.walletAddress,
  txHash: p.txHash ?? '',
  explorerUrl: p.explorerUrl ?? '',
  holdUntil: p.holdUntil.toISOString(),
  reason: p.rejectReason ?? '',
  status: p.status.toLowerCase(),
  requestedAt: p.createdAt.toISOString(),
  reviewedAt: p.reviewedAt?.toISOString() ?? null,
  paidAt: p.paidAt?.toISOString() ?? null,
});

const payoutInclude = { affiliate: { select: { email: true, username: true, affiliateProfile: { select: { name: true } } } } } as const;

export async function listPayoutsForAdmin(opts: { status?: string; network?: string; affiliateId?: string; page: number; pageSize: number }) {
  const status = opts.status?.toUpperCase() as AffiliatePayoutStatus | undefined;
  const where: Prisma.AffiliatePayoutWhereInput = {
    ...(status && ['PENDING', 'APPROVED', 'REJECTED', 'PAID'].includes(status) ? { status } : {}),
    ...(opts.network ? { network: opts.network.toUpperCase() } : {}),
    ...(opts.affiliateId ? { affiliateUserId: opts.affiliateId } : {}),
  };
  const [rows, total] = await Promise.all([
    prisma.affiliatePayout.findMany({ where, include: payoutInclude, orderBy: [{ createdAt: 'desc' }, { id: 'asc' }], skip: (opts.page - 1) * opts.pageSize, take: opts.pageSize }),
    prisma.affiliatePayout.count({ where }),
  ]);
  return { items: rows.map(adminPayoutView), total, page: opts.page, pageSize: opts.pageSize };
}

export async function getPayoutForAdmin(id: string) {
  const p = await prisma.affiliatePayout.findUnique({ where: { id }, include: payoutInclude });
  if (!p) throw ApiError.notFound('Payout not found');
  return adminPayoutView(p);
}

async function loadPayout(id: string) {
  const p = await prisma.affiliatePayout.findUnique({ where: { id }, include: { affiliate: { select: { email: true, isActive: true } } } });
  if (!p) throw ApiError.notFound('Payout not found');
  return p;
}

// Approve: only after the hold period of its commissions, never for a suspended affiliate, never while payouts are paused.
export async function approveAffiliatePayout(id: string, adminId: string) {
  const p = await loadPayout(id);
  if (p.status !== 'PENDING') throw ApiError.conflict('Only pending payouts can be approved');
  if (p.holdUntil.getTime() > Date.now()) throw ApiError.unprocessable('IN_HOLD_PERIOD', 'This payout is still inside its hold period', { holdUntil: p.holdUntil.toISOString() });
  if ((await getSetting('killSwitches')).pausePayouts) throw ApiError.unprocessable('PAYOUTS_PAUSED', 'Payouts are paused by a kill switch');
  const profile = await ensureProfile(prisma, p.affiliateUserId);
  if (profile.status !== 'ACTIVE') throw ApiError.unprocessable('AFFILIATE_SUSPENDED', 'This affiliate is suspended');

  const done = await prisma.affiliatePayout.updateMany({ where: { id, status: 'PENDING' }, data: { status: 'APPROVED', reviewedById: adminId, reviewedAt: new Date() } });
  if (done.count === 0) throw ApiError.conflict('This payout was changed by someone else');
  await audit({ actorId: adminId, action: 'affiliate.payout_approved', entity: 'AffiliatePayout', entityId: id, metadata: { amount: p.amount.toString() } });
  await notify(prisma, p.affiliateUserId, { type: 'payouts', title: 'Withdrawal approved', body: `Your withdrawal of $${money(p.amount)} was approved and will be sent soon.`, href: AFFILIATE_HREF.payouts });
  await sendEmail({ to: p.affiliate.email, ...emailTemplates.payoutUpdate('APPROVED', money(p.amount)) });
}

// Reject: the commissions go back to "withdrawable" so the affiliate can request again.
export async function rejectAffiliatePayout(id: string, adminId: string, reason: string) {
  const p = await loadPayout(id);
  if (p.status !== 'PENDING' && p.status !== 'APPROVED') throw ApiError.conflict('Only pending or approved payouts can be rejected');

  await prisma.$transaction(async (tx) => {
    const done = await tx.affiliatePayout.updateMany({
      where: { id, status: { in: ['PENDING', 'APPROVED'] } },
      data: { status: 'REJECTED', rejectReason: reason, reviewedById: adminId, reviewedAt: new Date() },
    });
    if (done.count === 0) throw ApiError.conflict('This payout was changed by someone else');
    await tx.commission.updateMany({ where: { payoutId: id }, data: { payoutId: null } });
    await audit({ actorId: adminId, action: 'affiliate.payout_rejected', entity: 'AffiliatePayout', entityId: id, metadata: { reason, amount: p.amount.toString() } }, tx);
  });
  await notify(prisma, p.affiliateUserId, { type: 'payouts', title: 'Withdrawal rejected', body: `Your withdrawal of $${money(p.amount)} was rejected: ${reason}`, href: AFFILIATE_HREF.payouts });
  await sendEmail({ to: p.affiliate.email, ...emailTemplates.payoutUpdate('REJECTED', money(p.amount)) });
}

// Paid: the admin sent USDC on BNB Smart Chain outside the system and saves the transaction hash as proof.
export async function markAffiliatePayoutPaid(id: string, adminId: string, txHash: string) {
  const p = await loadPayout(id);
  if (p.status !== 'APPROVED') throw ApiError.conflict('Only approved payouts can be marked as paid');
  const hash = txHash.trim();
  if (!isValidBscTxHash(hash)) throw ApiError.unprocessable('INVALID_TX_HASH', 'A BNB Smart Chain transaction hash is 0x followed by 64 hex characters');
  const dup = await prisma.affiliatePayout.findFirst({ where: { txHash: hash, id: { not: id } }, select: { id: true } });
  if (dup) throw ApiError.conflict('This transaction hash is already saved on another payout');

  const explorer = EXPLORER_TX_URL[p.network];
  await prisma.$transaction(async (tx) => {
    const now = new Date();
    const done = await tx.affiliatePayout.updateMany({
      where: { id, status: 'APPROVED' },
      data: { status: 'PAID', txHash: hash, explorerUrl: explorer ? `${explorer}${hash}` : null, paidAt: now },
    });
    if (done.count === 0) throw ApiError.conflict('This payout was changed by someone else');
    await tx.commission.updateMany({ where: { payoutId: id, status: 'APPROVED' }, data: { status: 'PAID', paidAt: now } });
    await audit({ actorId: adminId, action: 'affiliate.payout_paid', entity: 'AffiliatePayout', entityId: id, metadata: { txHash: hash, amount: p.amount.toString() } }, tx);
  });
  await notify(prisma, p.affiliateUserId, { type: 'payouts', title: 'Payout sent', body: `Your $${money(p.amount)} payout was sent in ${ASSET}.`, href: AFFILIATE_HREF.payouts });
  await sendEmail({ to: p.affiliate.email, ...emailTemplates.payoutUpdate('PAID', money(p.amount)) });
}