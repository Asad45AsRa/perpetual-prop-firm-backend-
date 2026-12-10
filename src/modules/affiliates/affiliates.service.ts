import type { AffiliateProfile, CommissionKind } from '@prisma/client';
import { logger } from '../../config/logger';
import { prisma, type Tx } from '../../config/prisma';
import { ApiError } from '../../utils/api-error';
import { toD, ZERO } from '../../utils/decimal';
import { audit } from '../audit/audit.service';
import { getSetting } from '../settings/settings.service';
import {
  AFFILIATE_LEVELS,
  commissionAmount,
  displayRef,
  levelNumber,
  money,
  parseAffiliateConfig,
  pctNumber,
  resolveTerms,
  type AffiliateConfig,
} from './affiliates.rules';

// =====================================================================
// Affiliate core: settings, profile, level + rates, commission creation (called by payments),
// commission release after the hold period, level achievements and dashboard notifications.
// Auth is NOT handled here: routes use the existing requirePortal('AFFILIATE') / requireAccess(...) guards.
// =====================================================================

export type Db = Tx | typeof prisma;

export const AFFILIATE_HREF = {
  base: '/affiliates/dashboard',
  referrals: '/affiliates/dashboard/referrals',
  commissions: '/affiliates/dashboard/commissions',
  payouts: '/affiliates/dashboard/payouts',
  giveaways: '/affiliates/dashboard/giveaways',
  certificates: '/affiliates/dashboard/certificates',
} as const;

export type NotificationType = 'referrals' | 'commissions' | 'payouts' | 'certificates' | 'giveaways' | 'leaderboard';

// ------------------------------ Settings / profile ------------------------------

export async function getAffiliateConfig(): Promise<AffiliateConfig> {
  const { config, error } = parseAffiliateConfig(await getSetting('affiliate'));
  if (error) logger.warn({ error }, 'Affiliate settings are invalid, the built-in defaults are used');
  return config;
}

/** Profile row of an affiliate (created on first use). Atomic, safe to call from two requests at once. */
export const ensureProfile = (db: Db, userId: string): Promise<AffiliateProfile> =>
  db.affiliateProfile.upsert({ where: { userId }, create: { userId }, update: {} });

export const countReferrals = (db: Db, userId: string, basis: 'SIGNUPS' | 'PAID') =>
  db.user.count({
    where: {
      referredById: userId,
      deletedAt: null,
      ...(basis === 'PAID' ? { purchases: { some: { status: 'PAID' as const, amount: { gt: 0 } } } } : {}),
    },
  });

/** Config + profile + referral count + the resulting level and rates of one affiliate. */
export async function loadTerms(db: Db, userId: string) {
  const config = await getAffiliateConfig();
  const profile = await ensureProfile(db, userId);
  const referrals = await countReferrals(db, userId, config.levelBasis);
  return { config, profile, referrals, terms: resolveTerms({ referrals, config, profile }) };
}

/** Blocks money / account changes of a suspended affiliate. Reading the dashboard stays possible. */
export function assertActive(profile: Pick<AffiliateProfile, 'status'>) {
  if (profile.status !== 'ACTIVE') throw ApiError.forbidden('Your affiliate account is suspended. Contact support.');
}

// -------------------------------- Notifications --------------------------------

export const notify = (db: Db, userId: string, n: { type: NotificationType; title: string; body: string; href?: string }) =>
  db.affiliateNotification.create({ data: { userId, type: n.type, title: n.title, body: n.body, href: n.href } });

// ----------------------------- Commission creation ------------------------------

const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1', '0.0.0.0', '::']);

// Fraud signal: the referred user signed in from an IP address the affiliate also used. It is only a flag for staff review.
async function detectFlag(db: Db, affiliateId: string, referredId: string): Promise<string | null> {
  const rows = await db.refreshToken.findMany({ where: { userId: referredId, ip: { not: null } }, select: { ip: true }, distinct: ['ip'], take: 25 });
  const ips = rows.map((r) => r.ip as string).filter((ip) => !LOOPBACK.has(ip));
  if (ips.length === 0) return null;
  const shared = await db.refreshToken.findFirst({ where: { userId: affiliateId, ip: { in: ips } }, select: { id: true } });
  return shared ? 'same-ip-signups' : null;
}

// Creates the referral commission when a referred user's purchase is paid (called by payments.service inside the activation
// transaction). The unique purchaseId column guarantees one commission per purchase.
//   * first paid purchase of the referred user  -> INITIAL commission at the affiliate's commission %
//   * every later paid purchase (renewal)       -> RECURRING commission at the recurring %
// The % is the admin override of that affiliate if there is one, otherwise the rate of the affiliate's level.
// The commission waits `holdDays` (PENDING) before it becomes withdrawable.
export async function createCommissionForPurchase(tx: Tx, purchaseId: string) {
  const purchase = await tx.purchase.findUniqueOrThrow({
    where: { id: purchaseId },
    include: { user: { select: { referredById: true } } },
  });
  const affiliateId = purchase.user.referredById;
  if (!affiliateId || affiliateId === purchase.userId) return; // basic fraud check
  if (toD(purchase.amount).lte(0)) return; // free (test) challenges earn no commission

  const existing = await tx.commission.findUnique({ where: { purchaseId } });
  if (existing) return;

  // Only active affiliates earn commission (the referrer must have joined the affiliate program)
  const affiliate = await tx.user.findUnique({ where: { id: affiliateId }, select: { role: true, portals: true, isActive: true, deletedAt: true } });
  if (!affiliate || affiliate.role !== 'USER' || !affiliate.isActive || affiliate.deletedAt || !affiliate.portals.includes('AFFILIATE')) return;
  const profile = await tx.affiliateProfile.findUnique({ where: { userId: affiliateId } });
  if (profile?.status === 'SUSPENDED') return;

  // One commission decision per referred user at a time, so two purchases cannot both be "the first one"
  await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${purchase.userId}::uuid FOR UPDATE`;
  const earlier = await tx.purchase.count({ where: { userId: purchase.userId, status: 'PAID', amount: { gt: 0 }, id: { not: purchaseId } } });
  const kind: CommissionKind = earlier === 0 ? 'INITIAL' : 'RECURRING';

  const config = await getAffiliateConfig();
  const referrals = await countReferrals(tx, affiliateId, config.levelBasis);
  const terms = resolveTerms({ referrals, config, profile });
  const ratePct = kind === 'INITIAL' ? terms.commissionPct : terms.recurringPct;
  const amount = commissionAmount(purchase.amount, ratePct);
  if (amount.lte(0)) return; // 0 percent (admin choice) earns nothing

  const paidAt = purchase.paidAt ?? new Date();
  const holdUntil = new Date(paidAt.getTime() + terms.holdDays * 86_400_000);
  const flag = await detectFlag(tx, affiliateId, purchase.userId);

  const commission = await tx.commission.create({
    data: {
      affiliateUserId: affiliateId,
      purchaseId,
      amount: amount.toFixed(),
      kind,
      ratePct: ratePct.toFixed(),
      baseAmount: toD(purchase.amount).toFixed(),
      level: terms.level,
      referredUserId: purchase.userId,
      holdUntil,
      flag,
    },
  });
  await notify(tx, affiliateId, {
    type: 'commissions',
    title: 'Commission earned',
    body: `You earned $${money(amount)} from a ${kind === 'INITIAL' ? 'new' : 'renewal'} purchase.`,
    href: AFFILIATE_HREF.commissions,
  });
  await audit(
    { action: 'affiliate.commission_created', entity: 'Commission', entityId: commission.id, metadata: { affiliateId, purchaseId, kind, ratePct: ratePct.toFixed(), amount: amount.toFixed(), flag } },
    tx,
  );
}

// Reverses a commission (refund, chargeback, fraud). Only commissions that are not paid out and not inside a withdrawal request.
export async function rejectCommission(db: Db, commissionId: string, reason: string, actorId: string | null) {
  const c = await db.commission.findUnique({ where: { id: commissionId } });
  if (!c) throw ApiError.notFound('Commission not found');
  if (c.status === 'REJECTED') return c;
  if (c.status === 'PAID') throw ApiError.conflict('This commission was already paid out');
  if (c.payoutId) throw ApiError.conflict('This commission is part of a withdrawal request. Reject that payout first.');
  const done = await db.commission.updateMany({ where: { id: commissionId, status: { in: ['PENDING', 'APPROVED'] }, payoutId: null }, data: { status: 'REJECTED', reason } });
  if (done.count === 0) throw ApiError.conflict('The commission changed in the meantime. Reload and try again.');
  await audit({ actorId, action: 'affiliate.commission_rejected', entity: 'Commission', entityId: commissionId, metadata: { reason, amount: c.amount.toString() } }, db);
  return db.commission.findUniqueOrThrow({ where: { id: commissionId } });
}

/** What a refund flow should call for the refunded purchase. Returns null when the purchase earned no commission. */
export const reverseCommissionForPurchase = async (db: Db, purchaseId: string, reason: string, actorId: string | null = null) => {
  const c = await db.commission.findUnique({ where: { purchaseId }, select: { id: true } });
  return c ? rejectCommission(db, c.id, reason, actorId) : null;
};

// ------------------------------ Release after hold ------------------------------

// PENDING -> APPROVED (withdrawable) once the hold period is over. Skipped for suspended affiliates, for commissions that wait
// for an admin decision (no holdUntil = created before the hold existed) and, by setting, for flagged ones.
// Safe to run any time and from several places (job, withdrawal, dashboard): it only moves rows that are due.
export async function releaseDueCommissions(db: Db, affiliateId?: string): Promise<number> {
  const config = await getAffiliateConfig();
  const { count } = await db.commission.updateMany({
    where: {
      status: 'PENDING',
      holdUntil: { lte: new Date() },
      ...(config.holdFlaggedCommissions ? { flag: null } : {}),
      ...(affiliateId ? { affiliateUserId: affiliateId } : {}),
      affiliate: { is: { isActive: true, NOT: { affiliateProfile: { is: { status: 'SUSPENDED' } } } } },
    },
    data: { status: 'APPROVED', releasedAt: new Date() },
  });
  return count;
}

// -------------------------------- Balances --------------------------------

/** Money of one affiliate: what can be withdrawn, what is held, what is inside a request and what was paid. */
export async function getBalances(db: Db, userId: string) {
  const available = await db.commission.aggregate({ where: { affiliateUserId: userId, status: 'APPROVED', payoutId: null }, _sum: { amount: true } });
  const held = await db.commission.aggregate({ where: { affiliateUserId: userId, status: 'PENDING' }, _sum: { amount: true } });
  const inRequest = await db.affiliatePayout.aggregate({ where: { affiliateUserId: userId, status: { in: ['PENDING', 'APPROVED'] } }, _sum: { amount: true } });
  const paid = await db.affiliatePayout.aggregate({ where: { affiliateUserId: userId, status: 'PAID' }, _sum: { amount: true } });
  return {
    available: toD(available._sum.amount ?? 0),
    inHold: toD(held._sum.amount ?? 0),
    pendingApproval: toD(inRequest._sum.amount ?? 0),
    paidToDate: toD(paid._sum.amount ?? 0),
  };
}

// -------------------------------- Achievements --------------------------------

/** Records every level up to the current one (own referrals or admin) and tells the affiliate about new ones. */
export async function syncAchievements(db: Db, userId: string, known?: Awaited<ReturnType<typeof loadTerms>>) {
  const { terms } = known ?? (await loadTerms(db, userId));
  const reached = AFFILIATE_LEVELS.slice(0, levelNumber(terms.level));
  const have = new Set((await db.affiliateLevelAchievement.findMany({ where: { userId }, select: { level: true } })).map((a) => a.level));
  for (const level of reached) {
    if (have.has(level)) continue;
    const source = levelNumber(level) <= levelNumber(terms.autoLevel) ? 'REFERRALS' : 'ADMIN';
    const created = await db.affiliateLevelAchievement.createMany({ data: [{ userId, level, source }], skipDuplicates: true });
    if (created.count === 0) continue; // another request recorded it first
    await notify(db, userId, {
      type: 'certificates',
      title: 'Certificate unlocked',
      body: `Your Level ${levelNumber(level)} certificate is ready to download.`,
      href: AFFILIATE_HREF.certificates,
    });
    if (levelNumber(level) > 1) {
      await notify(db, userId, {
        type: 'giveaways',
        title: 'Giveaway unlocked',
        body: `The ${level} giveaway is available at your level.`,
        href: AFFILIATE_HREF.giveaways,
      });
    }
  }
}

// Hook called by sign-up (auth.service.ts) when a new user came through an affiliate's link. Never throws.
export async function onReferralSignup(referrerId: string, referredId: string): Promise<void> {
  try {
    const referrer = await prisma.user.findUnique({ where: { id: referrerId }, select: { portals: true, role: true } });
    if (!referrer || referrer.role !== 'USER' || !referrer.portals.includes('AFFILIATE')) return;
    const referred = await prisma.user.findUnique({ where: { id: referredId }, select: { id: true, username: true } });
    if (!referred) return;
    await notify(prisma, referrerId, { type: 'referrals', title: 'New referral', body: `${displayRef(referred)} signed up with your link.`, href: AFFILIATE_HREF.referrals });
    await syncAchievements(prisma, referrerId);
  } catch (err) {
    logger.warn({ err, referrerId }, 'Affiliate sign-up hook failed');
  }
}

// ------------------------------- Legacy summary -------------------------------

// GET /affiliates/me (first version of the API, kept so nothing that uses it breaks) plus level and rates.
export async function getAffiliateSummary(userId: string) {
  await releaseDueCommissions(prisma, userId);
  const user = await prisma.user.findUniqueOrThrow({ where: { id: userId }, select: { referralCode: true } });
  const { config, profile, referrals, terms } = await loadTerms(prisma, userId);
  const commissions = await prisma.commission.findMany({ where: { affiliateUserId: userId }, orderBy: { createdAt: 'desc' }, take: 100 });
  const sum = (status: string) => commissions.filter((c) => c.status === status).reduce((s, c) => s.plus(toD(c.amount)), ZERO).toString();

  return {
    referralCode: user.referralCode,
    referrals,
    pending: sum('PENDING'),
    approved: sum('APPROVED'),
    paid: sum('PAID'),
    commissions,
    status: profile.status,
    level: terms.level,
    levelNumber: levelNumber(terms.level),
    commissionPct: pctNumber(terms.commissionPct),
    recurringPct: pctNumber(terms.recurringPct),
    holdDays: terms.holdDays,
    minPayoutUsd: money(config.minPayoutUsd),
  };
}