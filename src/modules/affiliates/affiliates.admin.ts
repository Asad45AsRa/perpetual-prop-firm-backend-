import type { AffiliateLevel, AffiliateProfile, GiveawayRequestStatus, Prisma, User } from '@prisma/client';
import { prisma } from '../../config/prisma';
import { ApiError } from '../../utils/api-error';
import { Decimal, toD, ZERO } from '../../utils/decimal';
import { audit } from '../audit/audit.service';
import { notifyGiveaway } from './affiliates.perks';
import {
  AFFILIATE_HREF,
  getAffiliateConfig,
  getBalances,
  loadTerms,
  notify,
  rejectCommission,
  syncAchievements,
} from './affiliates.service';
import {
  conversionRate,
  
  isReservedReferralCode,
  isValidReferralCode,
  levelNumber,
  money,
  normalizeReferralCode,
  pctNumber,
  resolveTerms,
  type AffiliateConfig,
  type AffiliateLevelName,
} from './affiliates.rules';
import { referralLinkOf } from './affiliates.perks';

// Admin console side of the affiliate program. Every function here is called from affiliates.admin.routes.ts, which applies the
// existing RBAC guards (requireAccess('affiliates', ...) and requireAccess('affiliate-payouts', ..., 'payout.approve')).

type AffiliateUser = Pick<User, 'id' | 'email' | 'username' | 'avatar' | 'referralCode' | 'signupPlatform' | 'signupHandle' | 'createdAt' | 'isActive'> & {
  affiliateProfile: AffiliateProfile | null;
};

const userSelect = {
  id: true,
  email: true,
  username: true,
  avatar: true,
  referralCode: true,
  signupPlatform: true,
  signupHandle: true,
  createdAt: true,
  isActive: true,
  affiliateProfile: true,
} as const;

const isAffiliateWhere: Prisma.UserWhereInput = { role: 'USER', deletedAt: null, portals: { has: 'AFFILIATE' } };

// ---------------------------------- Views -----------------------------------

type Stats = { referrals: number; clicks: number; earnings: Decimal; flags: string[] };

function view(u: AffiliateUser, stats: Stats, config: AffiliateConfig) {
  const p = u.affiliateProfile;
  const terms = resolveTerms({ referrals: stats.referrals, config, profile: p });
  return {
    id: u.id,
    name: p?.name ?? u.username ?? u.email.split('@')[0],
    email: u.email,
    username: u.username,
    code: u.referralCode,
    referralLink: referralLinkOf(u.referralCode),
    platform: u.signupPlatform,
    handle: u.signupHandle,
    referrals: stats.referrals,
    clicks: stats.clicks,
    conversionRate: conversionRate(stats.clicks, stats.referrals),
    level: terms.level,
    levelNumber: levelNumber(terms.level),
    autoLevel: terms.autoLevel,
    // null = follows the level / platform setting, a value = set by an admin for this affiliate
    levelOverride: p?.levelOverride ?? null,
    commission: pctNumber(terms.commissionPct),
    commissionOverride: p?.commissionPctOverride ? pctNumber(p.commissionPctOverride) : null,
    recurring: pctNumber(terms.recurringPct),
    recurringOverride: p?.recurringPctOverride ? pctNumber(p.recurringPctOverride) : null,
    holdDays: terms.holdDays,
    holdDaysOverride: p?.holdDays ?? null,
    earnings: Number(money(stats.earnings)),
    fraudFlags: stats.flags.join(', '),
    status: (p?.status ?? 'ACTIVE').toLowerCase(),
    suspendReason: p?.suspendReason ?? null,
    payoutWallet: p?.payoutWallet ?? null,
    joinedAt: u.createdAt.toISOString(),
    version: p?.version ?? 1,
  };
}

async function statsFor(ids: string[], config: AffiliateConfig): Promise<Map<string, Stats>> {
  const out = new Map<string, Stats>(ids.map((id) => [id, { referrals: 0, clicks: 0, earnings: ZERO, flags: [] }]));
  if (ids.length === 0) return out;
  const [refs, clicks, earned, flags] = await Promise.all([
    prisma.user.groupBy({
      by: ['referredById'],
      where: { referredById: { in: ids }, deletedAt: null, ...(config.levelBasis === 'PAID' ? { purchases: { some: { status: 'PAID' as const, amount: { gt: 0 } } } } : {}) },
      _count: true,
    }),
    prisma.referralClick.groupBy({ by: ['affiliateUserId'], where: { affiliateUserId: { in: ids } }, _count: true }),
    prisma.commission.groupBy({ by: ['affiliateUserId'], where: { affiliateUserId: { in: ids }, status: { not: 'REJECTED' } }, _sum: { amount: true } }),
    prisma.commission.findMany({ where: { affiliateUserId: { in: ids }, flag: { not: null } }, select: { affiliateUserId: true, flag: true }, distinct: ['affiliateUserId', 'flag'] }),
  ]);
  for (const r of refs) if (r.referredById) out.get(r.referredById)!.referrals = r._count;
  for (const c of clicks) out.get(c.affiliateUserId)!.clicks = c._count;
  for (const e of earned) out.get(e.affiliateUserId)!.earnings = toD(e._sum.amount ?? 0);
  for (const f of flags) if (f.flag) out.get(f.affiliateUserId)!.flags.push(f.flag);
  return out;
}

// --------------------------------- Affiliates -----------------------------------

export async function listAffiliates(opts: { search?: string; status?: string; fraudFlags?: string; facet?: string; page: number; pageSize: number }) {
  const status = opts.status?.toLowerCase();
  const search = opts.search?.trim();
  const where: Prisma.UserWhereInput = {
    ...isAffiliateWhere,
    ...(search
      ? {
          OR: [
            { email: { contains: search, mode: 'insensitive' } },
            { username: { contains: search, mode: 'insensitive' } },
            { referralCode: { contains: search, mode: 'insensitive' } },
            { affiliateProfile: { is: { name: { contains: search, mode: 'insensitive' } } } },
          ],
        }
      : {}),
    ...(status === 'suspended' ? { affiliateProfile: { is: { status: 'SUSPENDED' as const } } } : {}),
    ...(status === 'active' ? { NOT: { affiliateProfile: { is: { status: 'SUSPENDED' as const } } } } : {}),
    ...(opts.fraudFlags ? { commissions: { some: { flag: opts.fraudFlags === 'any' ? { not: null } : opts.fraudFlags } } } : {}),
  };
  const config = await getAffiliateConfig();
  const [rows, total] = await Promise.all([
    prisma.user.findMany({ where, select: userSelect, orderBy: [{ createdAt: 'desc' }, { id: 'asc' }], skip: (opts.page - 1) * opts.pageSize, take: opts.pageSize }),
    prisma.user.count({ where }),
  ]);
  const stats = await statsFor(rows.map((r) => r.id), config);

  const facets: Record<string, string[]> = {};
  for (const key of (opts.facet ?? '').split(',').filter(Boolean)) {
    if (key === 'status') facets.status = ['active', 'suspended'];
    if (key === 'fraudFlags') {
      const flags = await prisma.commission.findMany({ where: { flag: { not: null } }, select: { flag: true }, distinct: ['flag'] });
      facets.fraudFlags = flags.map((f) => f.flag as string).sort();
    }
  }
  return { items: rows.map((r) => view(r, stats.get(r.id)!, config)), total, page: opts.page, pageSize: opts.pageSize, facets };
}

/** Same rows as the list, up to 5000, for "Export". */
export async function exportAffiliates() {
  const config = await getAffiliateConfig();
  const rows = await prisma.user.findMany({ where: isAffiliateWhere, select: userSelect, orderBy: { createdAt: 'desc' }, take: 5000 });
  const stats = await statsFor(rows.map((r) => r.id), config);
  return { items: rows.map((r) => view(r, stats.get(r.id)!, config)) };
}

async function loadAffiliate(id: string) {
  const u = await prisma.user.findFirst({ where: { id, ...isAffiliateWhere }, select: userSelect });
  if (!u) throw ApiError.notFound('Affiliate not found');
  return u;
}

export async function getAffiliate(id: string) {
  const u = await loadAffiliate(id);
  const config = await getAffiliateConfig();
  const stats = await statsFor([id], config);
  const balances = await getBalances(prisma, id);
  return {
    ...view(u, stats.get(id)!, config),
    balances: { available: money(balances.available), inHold: money(balances.inHold), pendingApproval: money(balances.pendingApproval), paidToDate: money(balances.paidToDate) },
  };
}

// An admin value that equals the standard one is stored as "no override", so the affiliate keeps following level upgrades.
const pctOverride = (value: number | null | undefined, standard: Decimal): Decimal | null | undefined => {
  if (value === undefined) return undefined;
  if (value === null) return null;
  return toD(value).eq(standard) ? null : toD(value);
};

export interface CreateAffiliateInput {
  name: string;
  email: string;
  code: string;
  commission?: number | null;
  holdDays?: number | null;
  status?: 'active' | 'suspended';
}

// "Add Affiliate": a customer with the affiliate dashboard. A person who already has an account gets the dashboard added.
// They sign in the normal way (e-mail code), so no password or extra auth is created here.
export async function createAffiliate(input: CreateAffiliateInput, actorId: string) {
  const email = input.email.trim().toLowerCase();
  const code = normalizeReferralCode(input.code);
  if (!isValidReferralCode(code) || isReservedReferralCode(code)) throw ApiError.badRequest('Use 3–20 letters, numbers, - or _ for the referral code (reserved words are not allowed)');

  const existing = await prisma.user.findUnique({ where: { email } });
  if (existing && (existing.role !== 'USER' || existing.deletedAt)) throw ApiError.badRequest('This e-mail belongs to a staff or deleted account');
  const taken = await prisma.user.findUnique({ where: { referralCode: code }, select: { id: true } });
  if (taken && taken.id !== existing?.id) throw ApiError.conflict('This referral code is already taken');

  const config = await getAffiliateConfig();
  const standard = config.levels[0];
  const commissionPctOverride = pctOverride(input.commission, standard.commissionPct);
  const holdDays = input.holdDays == null || input.holdDays === config.holdDays ? null : input.holdDays;

  const id = await prisma.$transaction(async (tx) => {
    const user = existing
      ? await tx.user.update({
          where: { id: existing.id },
          data: { referralCode: code, ...(existing.portals.includes('AFFILIATE') ? {} : { portals: { push: 'AFFILIATE' } }) },
        })
      : await tx.user.create({ data: { email, role: 'USER', portals: ['AFFILIATE'], referralCode: code, emailVerified: false } });
    await tx.affiliateProfile.upsert({
      where: { userId: user.id },
      create: {
        userId: user.id,
        name: input.name.trim(),
        status: input.status === 'suspended' ? 'SUSPENDED' : 'ACTIVE',
        suspendedAt: input.status === 'suspended' ? new Date() : null,
        commissionPctOverride: commissionPctOverride?.toFixed() ?? null,
        holdDays,
      },
      update: {
        name: input.name.trim(),
        status: input.status === 'suspended' ? 'SUSPENDED' : 'ACTIVE',
        ...(commissionPctOverride !== undefined ? { commissionPctOverride: commissionPctOverride?.toFixed() ?? null } : {}),
        holdDays,
        version: { increment: 1 },
      },
    });
    await audit({ actorId, action: 'affiliate.created', entity: 'Affiliate', entityId: user.id, metadata: { email, code, existingUser: !!existing } }, tx);
    return user.id;
  });
  return getAffiliate(id);
}

export interface UpdateAffiliateInput {
  name?: string;
  /** Commission % for the first purchase. null = back to the level's rate. */
  commission?: number | null;
  /** Recurring % for renewals. null = back to the level's rate. */
  recurring?: number | null;
  holdDays?: number | null;
  /** Force a level (pass a level). null = back to the level the referrals earn. */
  level?: AffiliateLevelName | null;
  status?: 'active' | 'suspended';
  reason?: string;
  ifVersion?: number;
}

// Rates apply to FUTURE commissions only; commissions that already exist keep the rate they were created with.
export async function updateAffiliate(id: string, input: UpdateAffiliateInput, actorId: string) {
  await loadAffiliate(id);
  const known = await loadTerms(prisma, id);
  const { config, profile } = known;

  // Compare against the standard rates of the level the affiliate will have after this change
  const nextLevel: AffiliateLevelName = input.level === undefined ? known.terms.level : (input.level ?? known.terms.autoLevel);
  const levelCfg = config.levels.find((l) => l.level === nextLevel)!;

  const data: Prisma.AffiliateProfileUpdateManyMutationInput = {};
  const before: Record<string, unknown> = {};
  const after: Record<string, unknown> = {};
  const change = (key: string, from: unknown, to: unknown) => {
    if (JSON.stringify(from) === JSON.stringify(to)) return false;
    before[key] = from;
    after[key] = to;
    return true;
  };

  if (input.name !== undefined && change('name', profile.name, input.name.trim())) data.name = input.name.trim();
  if (input.level !== undefined && change('levelOverride', profile.levelOverride, input.level)) data.levelOverride = input.level;
  const commission = pctOverride(input.commission, levelCfg.commissionPct);
  if (commission !== undefined && change('commissionPctOverride', profile.commissionPctOverride?.toString() ?? null, commission?.toFixed() ?? null)) {
    data.commissionPctOverride = commission?.toFixed() ?? null;
  }
  const recurring = pctOverride(input.recurring, levelCfg.recurringPct);
  if (recurring !== undefined && change('recurringPctOverride', profile.recurringPctOverride?.toString() ?? null, recurring?.toFixed() ?? null)) {
    data.recurringPctOverride = recurring?.toFixed() ?? null;
  }
  if (input.holdDays !== undefined) {
    const hold = input.holdDays === null || input.holdDays === config.holdDays ? null : input.holdDays;
    if (change('holdDays', profile.holdDays, hold)) data.holdDays = hold;
  }
  if (input.status !== undefined) {
    const next = input.status === 'suspended' ? 'SUSPENDED' : 'ACTIVE';
    if (change('status', profile.status, next)) {
      if (next === 'SUSPENDED' && !input.reason?.trim()) throw ApiError.badRequest('A reason is required to suspend an affiliate');
      data.status = next;
      data.suspendReason = next === 'SUSPENDED' ? input.reason!.trim() : null;
      data.suspendedAt = next === 'SUSPENDED' ? new Date() : null;
    }
  }

  if (Object.keys(data).length > 0) {
    const done = await prisma.affiliateProfile.updateMany({
      where: { userId: id, ...(input.ifVersion !== undefined ? { version: input.ifVersion } : {}) },
      data: { ...data, version: { increment: 1 } },
    });
    if (done.count === 0) throw ApiError.conflict('This record was changed by someone else. Reload and try again.');
    await audit({ actorId, action: 'affiliate.updated', entity: 'Affiliate', entityId: id, metadata: { before: before as Prisma.InputJsonValue, after: after as Prisma.InputJsonValue, reason: input.reason ?? null } });

    // Tell the affiliate about changes that matter to them
    if ('levelOverride' in after || 'commissionPctOverride' in after || 'recurringPctOverride' in after) {
      const fresh = await loadTerms(prisma, id);
      await syncAchievements(prisma, id, fresh);
      await notify(prisma, id, {
        type: 'commissions',
        title: 'Your commission terms were updated',
        body: `You are now Level ${levelNumber(fresh.terms.level)} (${fresh.terms.level}) with ${pctNumber(fresh.terms.commissionPct)}% commission and ${pctNumber(fresh.terms.recurringPct)}% recurring.`,
        href: AFFILIATE_HREF.commissions,
      });
    }
  }
  return getAffiliate(id);
}

export const setAffiliateStatus = (id: string, status: 'active' | 'suspended', reason: string | undefined, actorId: string) =>
  updateAffiliate(id, { status, reason: reason ?? 'Restored by an admin' }, actorId);

// --------------------------------- Referrals -----------------------------------

/** Referred people. status: "purchased" | "signed up" | "reversed" (every commission of the person was rejected). */
export async function listReferralsAdmin(opts: { affiliateId?: string; status?: string; page: number; pageSize: number }) {
  const paid = { status: 'PAID' as const, amount: { gt: 0 } };
  const s = opts.status?.toLowerCase();
  const where: Prisma.UserWhereInput = {
    deletedAt: null,
    referredById: opts.affiliateId ?? { not: null },
    ...(s === 'purchased' ? { purchases: { some: paid } } : s === 'signed up' ? { purchases: { none: paid } } : {}),
  };
  const [rows, total] = await Promise.all([
    prisma.user.findMany({
      where,
      select: { id: true, email: true, username: true, createdAt: true, referredById: true },
      orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
      skip: (opts.page - 1) * opts.pageSize,
      take: opts.pageSize,
    }),
    prisma.user.count({ where }),
  ]);
  const ids = rows.map((r) => r.id);
  const [purchases, commissions] = ids.length
    ? await Promise.all([
        prisma.purchase.groupBy({ by: ['userId'], where: { ...paid, userId: { in: ids } }, _sum: { amount: true } }),
        prisma.commission.findMany({ where: { referredUserId: { in: ids } }, select: { referredUserId: true, amount: true, status: true, flag: true } }),
      ])
    : [[], []];
  const spent = new Map(purchases.map((p) => [p.userId, p._sum.amount]));

  return {
    items: rows.map((r) => {
      const mine = commissions.filter((c) => c.referredUserId === r.id);
      const live = mine.filter((c) => c.status !== 'REJECTED');
      const status = !spent.has(r.id) ? 'signed up' : mine.length > 0 && live.length === 0 ? 'reversed' : 'purchased';
      return {
        id: r.id,
        affiliateId: r.referredById,
        trader: r.username ?? r.email,
        status,
        amount: Number(money(spent.get(r.id))),
        commission: Number(money(live.reduce((sum, c) => sum.plus(toD(c.amount)), ZERO))),
        flag: mine.find((c) => c.flag)?.flag ?? '',
        at: r.createdAt.toISOString(),
      };
    }),
    total,
    page: opts.page,
    pageSize: opts.pageSize,
  };
}

// -------------------------------- Commissions ---------------------------------

const commissionView = (c: {
  id: string; affiliateUserId: string; amount: Decimal | { toString(): string }; baseAmount: { toString(): string }; ratePct: { toString(): string };
  kind: string; status: string; level: string | null; flag: string | null; reason: string | null; holdUntil: Date | null; payoutId: string | null; createdAt: Date;
  affiliate: { email: string; username: string | null }; referredUser: { email: string; username: string | null } | null;
}) => ({
  id: c.id,
  affiliateId: c.affiliateUserId,
  affiliate: c.affiliate.username ?? c.affiliate.email,
  trader: c.referredUser ? (c.referredUser.username ?? c.referredUser.email) : '',
  kind: c.kind,
  level: c.level,
  ratePct: pctNumber(c.ratePct),
  sale: Number(money(c.baseAmount)),
  amount: Number(money(c.amount)),
  status: c.status,
  flag: c.flag ?? '',
  reason: c.reason ?? '',
  holdUntil: c.holdUntil?.toISOString() ?? null,
  payoutId: c.payoutId,
  at: c.createdAt.toISOString(),
});

const commissionInclude = { affiliate: { select: { email: true, username: true } }, referredUser: { select: { email: true, username: true } } } as const;

export async function listCommissionsAdmin(opts: { affiliateId?: string; status?: string; kind?: string; flagged?: boolean; page: number; pageSize: number }) {
  const status = opts.status?.toUpperCase();
  const kind = opts.kind?.toUpperCase();
  const where: Prisma.CommissionWhereInput = {
    ...(opts.affiliateId ? { affiliateUserId: opts.affiliateId } : {}),
    ...(status && ['PENDING', 'APPROVED', 'PAID', 'REJECTED'].includes(status) ? { status: status as 'PENDING' } : {}),
    ...(kind && ['INITIAL', 'RECURRING'].includes(kind) ? { kind: kind as 'INITIAL' } : {}),
    ...(opts.flagged ? { flag: { not: null } } : {}),
  };
  const [rows, total] = await Promise.all([
    prisma.commission.findMany({ where, include: commissionInclude, orderBy: [{ createdAt: 'desc' }, { id: 'asc' }], skip: (opts.page - 1) * opts.pageSize, take: opts.pageSize }),
    prisma.commission.count({ where }),
  ]);
  return { items: rows.map(commissionView), total, page: opts.page, pageSize: opts.pageSize };
}

// Manual decisions on one commission:
//   status APPROVED  -> release it now (skip the rest of the hold period, or approve a flagged / legacy one)
//   status REJECTED  -> reverse it (refund, fraud). A reason is required.
//   clearFlag        -> the fraud flag was checked, the normal release rules apply again
// Marking PAID by hand is not possible: a commission becomes PAID when the withdrawal that contains it is marked paid.
export async function updateCommissionAdmin(id: string, input: { status?: 'APPROVED' | 'REJECTED' | 'PAID'; reason?: string; clearFlag?: boolean }, actorId: string) {
  const c = await prisma.commission.findUnique({ where: { id } });
  if (!c) throw ApiError.notFound('Commission not found');

  if (input.status === 'PAID') throw ApiError.conflict('A commission is marked paid automatically when its withdrawal is marked paid');
  if (input.status === 'REJECTED') {
    if (!input.reason?.trim()) throw ApiError.badRequest('A reason is required to reject a commission');
    await rejectCommission(prisma, id, input.reason.trim(), actorId);
  } else if (input.status === 'APPROVED') {
    const done = await prisma.commission.updateMany({ where: { id, status: 'PENDING' }, data: { status: 'APPROVED', releasedAt: new Date() } });
    if (done.count === 0 && c.status !== 'APPROVED') throw ApiError.conflict('Only pending commissions can be approved');
    if (done.count > 0) await audit({ actorId, action: 'affiliate.commission_approved', entity: 'Commission', entityId: id, metadata: { amount: c.amount.toString() } });
  }
  if (input.clearFlag && c.flag) {
    await prisma.commission.update({ where: { id }, data: { flag: null } });
    await audit({ actorId, action: 'affiliate.commission_flag_cleared', entity: 'Commission', entityId: id, metadata: { flag: c.flag } });
  }
  const fresh = await prisma.commission.findUniqueOrThrow({ where: { id }, include: commissionInclude });
  return commissionView(fresh);
}

// ---------------------------------- Giveaways ---------------------------------

const giveawayView = (r: { id: string; userId: string; level: AffiliateLevel; status: GiveawayRequestStatus; note: string | null; createdAt: Date; reviewedAt: Date | null; user: { email: string; username: string | null } }) => ({
  id: r.id,
  affiliateId: r.userId,
  affiliate: r.user.username ?? r.user.email,
  level: r.level,
  status: r.status.toLowerCase(),
  note: r.note ?? '',
  requestedAt: r.createdAt.toISOString(),
  reviewedAt: r.reviewedAt?.toISOString() ?? null,
});

export async function listGiveawayRequests(opts: { status?: string; page: number; pageSize: number }) {
  const status = opts.status?.toUpperCase();
  const where: Prisma.GiveawayRequestWhereInput = status && ['PENDING', 'APPROVED', 'REJECTED', 'FULFILLED'].includes(status) ? { status: status as GiveawayRequestStatus } : {};
  const [rows, total] = await Promise.all([
    prisma.giveawayRequest.findMany({ where, include: { user: { select: { email: true, username: true } } }, orderBy: [{ createdAt: 'desc' }, { id: 'asc' }], skip: (opts.page - 1) * opts.pageSize, take: opts.pageSize }),
    prisma.giveawayRequest.count({ where }),
  ]);
  return { items: rows.map(giveawayView), total, page: opts.page, pageSize: opts.pageSize };
}

// PENDING -> APPROVED | REJECTED, APPROVED -> FULFILLED | REJECTED
const GIVEAWAY_FROM: Record<'APPROVED' | 'REJECTED' | 'FULFILLED', GiveawayRequestStatus[]> = {
  APPROVED: ['PENDING'],
  REJECTED: ['PENDING', 'APPROVED'],
  FULFILLED: ['APPROVED'],
};

export async function decideGiveawayRequest(id: string, to: 'APPROVED' | 'REJECTED' | 'FULFILLED', actorId: string, note?: string) {
  const r = await prisma.giveawayRequest.findUnique({ where: { id } });
  if (!r) throw ApiError.notFound('Request not found');
  const done = await prisma.giveawayRequest.updateMany({
    where: { id, status: { in: GIVEAWAY_FROM[to] } },
    data: { status: to, reviewedById: actorId, reviewedAt: new Date(), ...(note ? { note } : {}) },
  });
  if (done.count === 0) throw ApiError.conflict(`A ${r.status.toLowerCase()} request cannot be set to ${to.toLowerCase()}`);
  await audit({ actorId, action: `affiliate.giveaway_${to.toLowerCase()}`, entity: 'GiveawayRequest', entityId: id, metadata: { level: r.level } });
  const text = { APPROVED: 'was approved', REJECTED: 'was not approved', FULFILLED: 'was fulfilled' }[to];
  await notifyGiveaway(r.userId, 'Giveaway request update', `Your ${r.level} giveaway request ${text}.`);
  const fresh = await prisma.giveawayRequest.findUniqueOrThrow({ where: { id }, include: { user: { select: { email: true, username: true } } } });
  return giveawayView(fresh);
}