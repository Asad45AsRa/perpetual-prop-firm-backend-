import type { Prisma } from '@prisma/client';
import { prisma } from '../../config/prisma';
import { toD, ZERO } from '../../utils/decimal';
import { getBalances, loadTerms, releaseDueCommissions, syncAchievements } from './affiliates.service';
import { referralLinkOf } from './affiliates.perks';
import {
  AFFILIATE_LEVELS,
  addDays,
  conversionRate,
  dayKey,
  daysBetween,
  displayRef,
  levelNumber,
  levelRange,
  money,
  percentChange,
  pctNumber,
  rangeDays,
  startOfUtcDay,
  startOfUtcMonth,
  type RangeKey,
} from './affiliates.rules';

// Read models of the affiliate dashboard (Overview, Referrals, Commissions, Leaderboard). Money is returned as strings with two
// decimals ("930.00"), percentages as plain numbers (15), dates as ISO strings.

const earned = { status: { not: 'REJECTED' as const } };
const paidPurchase = { status: 'PAID' as const, amount: { gt: 0 } };

export async function countClicks(userId: string) {
  return prisma.referralClick.count({ where: { affiliateUserId: userId } });
}

// ------------------------------- Referrals --------------------------------

export type ReferralFilter = 'all' | 'active' | 'pending';

/** "Active" = the referred user bought a paid challenge. "Pending" = signed up, nothing bought yet. */
export async function listReferrals(userId: string, opts: { status: ReferralFilter; page: number; pageSize: number }) {
  const base: Prisma.UserWhereInput = { referredById: userId, deletedAt: null };
  const where: Prisma.UserWhereInput =
    opts.status === 'active'
      ? { ...base, purchases: { some: paidPurchase } }
      : opts.status === 'pending'
        ? { ...base, purchases: { none: paidPurchase } }
        : base;

  const [rows, total, all, active] = await Promise.all([
    prisma.user.findMany({
      where,
      select: { id: true, username: true, createdAt: true },
      orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
      skip: (opts.page - 1) * opts.pageSize,
      take: opts.pageSize,
    }),
    prisma.user.count({ where }),
    prisma.user.count({ where: base }),
    prisma.user.count({ where: { ...base, purchases: { some: paidPurchase } } }),
  ]);

  const ids = rows.map((r) => r.id);
  const [commissions, purchases] = ids.length
    ? await Promise.all([
        prisma.commission.groupBy({ by: ['referredUserId'], where: { affiliateUserId: userId, ...earned, referredUserId: { in: ids } }, _sum: { amount: true } }),
        prisma.purchase.groupBy({ by: ['userId'], where: { ...paidPurchase, userId: { in: ids } }, _count: true }),
      ])
    : [[], []];
  const commissionOf = new Map(commissions.map((c) => [c.referredUserId, c._sum.amount]));
  const hasPurchase = new Set(purchases.map((p) => p.userId));

  return {
    items: rows.map((r) => ({
      id: r.id,
      user: displayRef(r),
      date: r.createdAt.toISOString(),
      status: hasPurchase.has(r.id) ? ('Active' as const) : ('Pending' as const),
      commission: money(commissionOf.get(r.id)),
    })),
    total,
    page: opts.page,
    pageSize: opts.pageSize,
    counts: { all, active, pending: all - active },
  };
}

// -------------------------------- Overview --------------------------------

export async function getOverview(userId: string) {
  await releaseDueCommissions(prisma, userId);
  const known = await loadTerms(prisma, userId);
  await syncAchievements(prisma, userId, known);
  const { config, profile, referrals, terms } = known;

  const now = new Date();
  const monthStart = startOfUtcMonth(now);
  const [user, clicks, referralsThisMonth, allTime, thisMonth, balances, recent] = await Promise.all([
    prisma.user.findUniqueOrThrow({ where: { id: userId }, select: { username: true, avatar: true, referralCode: true } }),
    countClicks(userId),
    prisma.user.count({ where: { referredById: userId, deletedAt: null, createdAt: { gte: monthStart } } }),
    prisma.commission.aggregate({ where: { affiliateUserId: userId, ...earned }, _sum: { amount: true } }),
    prisma.commission.aggregate({ where: { affiliateUserId: userId, ...earned, createdAt: { gte: monthStart } }, _sum: { amount: true } }),
    getBalances(prisma, userId),
    listReferrals(userId, { status: 'all', page: 1, pageSize: 4 }),
  ]);
  const signups = await prisma.user.count({ where: { referredById: userId, deletedAt: null } });

  return {
    profile: {
      username: user.username,
      avatar: user.avatar,
      referralCode: user.referralCode,
      referralLink: referralLinkOf(user.referralCode),
      status: profile.status,
      level: terms.level,
      levelNumber: levelNumber(terms.level),
    },
    stats: {
      totalReferrals: referrals,
      referralsThisMonth,
      totalCommissions: money(allTime._sum.amount),
      commissionsThisMonth: money(thisMonth._sum.amount),
      // Withdrawable now (the "Pending Payout" card) and what is still inside the hold period
      pendingPayout: money(balances.available),
      inHold: money(balances.inHold),
      clicks,
      signups,
      conversionRate: conversionRate(clicks, signups),
    },
    levelProgress: {
      level: terms.level,
      referrals,
      nextLevel: terms.nextLevel?.level ?? null,
      nextLevelAt: terms.nextLevel?.minReferrals ?? null,
      progress: terms.progress,
      milestones: config.levels.map((l) => ({ level: l.level, levelNumber: levelNumber(l.level), minReferrals: l.minReferrals, reached: referrals >= l.minReferrals || levelNumber(terms.level) >= levelNumber(l.level) })),
    },
    recentReferrals: recent.items,
  };
}

// -------------------------------- Earnings --------------------------------

/**
 * Daily series for the Earnings chart. earnings = all commission earned that day (initial + recurring),
 * recurring = the part of it that came from renewals, signups = people who joined through the link that day.
 * "all" covers at most the last 365 days.
 */
export async function getEarnings(userId: string, range: RangeKey) {
  const now = new Date();
  const days = rangeDays(range);
  let from: Date;
  if (days) {
    from = startOfUtcDay(addDays(now, -(days - 1)));
  } else {
    const [firstCommission, firstReferral] = await Promise.all([
      prisma.commission.findFirst({ where: { affiliateUserId: userId, ...earned }, orderBy: { createdAt: 'asc' }, select: { createdAt: true } }),
      prisma.user.findFirst({ where: { referredById: userId, deletedAt: null }, orderBy: { createdAt: 'asc' }, select: { createdAt: true } }),
    ]);
    const first = [firstCommission?.createdAt, firstReferral?.createdAt].filter((d): d is Date => !!d).sort((a, b) => a.getTime() - b.getTime())[0];
    const floor = startOfUtcDay(addDays(now, -364));
    from = first ? new Date(Math.max(startOfUtcDay(first).getTime(), floor.getTime())) : startOfUtcDay(now);
  }

  const [commissions, referrals, totalReferrals] = await Promise.all([
    prisma.commission.findMany({ where: { affiliateUserId: userId, ...earned, createdAt: { gte: from } }, select: { createdAt: true, amount: true, kind: true } }),
    prisma.user.findMany({ where: { referredById: userId, deletedAt: null, createdAt: { gte: from } }, select: { createdAt: true } }),
    prisma.user.count({ where: { referredById: userId, deletedAt: null } }),
  ]);

  const keys = daysBetween(from, now);
  const byDay = new Map(keys.map((k) => [k, { date: k, earnings: ZERO, recurring: ZERO, signups: 0 }]));
  for (const c of commissions) {
    const d = byDay.get(dayKey(c.createdAt));
    if (!d) continue;
    d.earnings = d.earnings.plus(toD(c.amount));
    if (c.kind === 'RECURRING') d.recurring = d.recurring.plus(toD(c.amount));
  }
  for (const r of referrals) {
    const d = byDay.get(dayKey(r.createdAt));
    if (d) d.signups += 1;
  }
  const series = keys.map((k) => byDay.get(k)!);
  const total = series.reduce((s, d) => s.plus(d.earnings), ZERO);
  const best = series.reduce<(typeof series)[number] | null>((b, d) => (d.earnings.gt(b?.earnings ?? 0) ? d : b), null);

  let previous: ReturnType<typeof percentChange> = null;
  if (days) {
    const prev = await prisma.commission.aggregate({
      where: { affiliateUserId: userId, ...earned, createdAt: { gte: addDays(from, -days), lt: from } },
      _sum: { amount: true },
    });
    previous = percentChange(total, prev._sum.amount ?? 0);
  }

  return {
    range,
    from: from.toISOString(),
    to: now.toISOString(),
    summary: {
      totalReferrals,
      referralsInRange: referrals.length,
      total: money(total),
      dailyAverage: money(total.div(Math.max(1, series.length))),
      bestDay: best ? { date: best.date, amount: money(best.earnings) } : null,
      // Percent change against the period of the same length right before this one (null for "all" or when it was 0)
      vsPrevious: previous,
    },
    series: series.map((d) => ({ date: d.date, earnings: money(d.earnings), recurring: money(d.recurring), signups: d.signups })),
  };
}

// ------------------------------- Leaderboard --------------------------------

type Ranked = { userId: string; total: ReturnType<typeof toD> }[];
const boardCache = new Map<string, { at: number; rows: Ranked }>();
const BOARD_TTL_MS = 30_000;

// Everyone who earned commission in the period, best first. Cached for 30 seconds (the same list serves every affiliate).
async function rankedEarners(range: RangeKey): Promise<Ranked> {
  const hit = boardCache.get(range);
  if (hit && Date.now() - hit.at < BOARD_TTL_MS) return hit.rows;
  const days = rangeDays(range);
  const grouped = await prisma.commission.groupBy({
    by: ['affiliateUserId'],
    where: { ...earned, ...(days ? { createdAt: { gte: addDays(new Date(), -days) } } : {}) },
    _sum: { amount: true },
    orderBy: [{ _sum: { amount: 'desc' } }, { affiliateUserId: 'asc' }],
  });
  const rows = grouped.map((g) => ({ userId: g.affiliateUserId, total: toD(g._sum.amount ?? 0) })).filter((r) => r.total.gt(0));
  boardCache.set(range, { at: Date.now(), rows });
  return rows;
}

const shortDate = (d: Date) => d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });

/** Podium (top 3) + the rest paged + the caller's own position. A private profile shows as "Anonymous" to everyone else. */
export async function getLeaderboard(userId: string, opts: { period: RangeKey; page: number; pageSize: number }) {
  const board = await rankedEarners(opts.period);
  const days = rangeDays(opts.period);
  const now = new Date();

  const podiumRows = board.slice(0, 3);
  const start = 3 + (opts.page - 1) * opts.pageSize;
  const pageRows = board.slice(start, start + opts.pageSize);
  const myIndex = board.findIndex((r) => r.userId === userId);

  const ids = [...new Set([...podiumRows, ...pageRows].map((r) => r.userId).concat(userId))];
  const users = await prisma.user.findMany({ where: { id: { in: ids } }, select: { id: true, username: true, avatar: true, leaderboardPublic: true } });
  const byId = new Map(users.map((u) => [u.id, u]));

  const entry = (rank: number, id: string, total: Ranked[number]['total'], self = false) => {
    const u = byId.get(id);
    const visible = self || u?.leaderboardPublic !== false;
    return { rank, name: visible && u ? displayRef(u) : 'Anonymous', avatar: visible ? (u?.avatar ?? null) : null, earning: money(total), isYou: id === userId };
  };

  return {
    period: {
      key: opts.period,
      label: days ? `${shortDate(addDays(now, -days))} – ${shortDate(now)}, ${now.getUTCFullYear()}` : 'All time',
    },
    podium: podiumRows.map((r, i) => ({ place: i + 1, ...entry(i + 1, r.userId, r.total) })),
    rows: pageRows.map((r, i) => entry(start + i + 1, r.userId, r.total)),
    total: Math.max(0, board.length - 3),
    page: opts.page,
    pageSize: opts.pageSize,
    // rank is null while the affiliate has earned nothing in this period
    you: myIndex >= 0 ? entry(myIndex + 1, userId, board[myIndex].total, true) : { ...entry(0, userId, ZERO, true), rank: null },
  };
}

// -------------------------------- Commissions --------------------------------

/** Commissions page: current rates, level table and totals. */
export async function getCommissionSummary(userId: string) {
  await releaseDueCommissions(prisma, userId);
  const known = await loadTerms(prisma, userId);
  await syncAchievements(prisma, userId, known);
  const { config, referrals, terms } = known;
  const monthStart = startOfUtcMonth(new Date());

  const [month, all, balances] = await Promise.all([
    prisma.commission.aggregate({ where: { affiliateUserId: userId, ...earned, createdAt: { gte: monthStart } }, _sum: { amount: true } }),
    prisma.commission.aggregate({ where: { affiliateUserId: userId, ...earned }, _sum: { amount: true } }),
    getBalances(prisma, userId),
  ]);
  const idx = AFFILIATE_LEVELS.indexOf(terms.level);

  return {
    level: terms.level,
    levelNumber: levelNumber(terms.level),
    commissionPct: pctNumber(terms.commissionPct),
    recurringPct: pctNumber(terms.recurringPct),
    // true = set by an admin for this affiliate (not the standard rate of the level)
    overridden: { level: terms.levelOverridden, commission: terms.commissionOverridden, recurring: terms.recurringOverridden },
    holdDays: terms.holdDays,
    thisMonth: money(month._sum.amount),
    allTime: money(all._sum.amount),
    available: money(balances.available),
    inHold: money(balances.inHold),
    currentLevel: {
      level: terms.level,
      levelNumber: levelNumber(terms.level),
      range: levelRange(idx, config.levels),
      referrals,
      progress: terms.progress,
      terms: `Commission ${pctNumber(terms.commissionPct)}% · Recurring ${pctNumber(terms.recurringPct)}%`,
    },
    levels: config.levels.map((l, i) => ({
      level: l.level,
      levelNumber: levelNumber(l.level),
      minReferrals: l.minReferrals,
      maxReferrals: config.levels[i + 1] ? config.levels[i + 1].minReferrals - 1 : null,
      range: levelRange(i, config.levels),
      commissionPct: pctNumber(l.commissionPct),
      recurringPct: pctNumber(l.recurringPct),
      current: l.level === terms.level,
    })),
  };
}

/** Commission history. status: pending (in hold) | available | paid | rejected | all. kind: initial | recurring | all. */
export async function listCommissions(userId: string, opts: { status?: string; kind?: string; page: number; pageSize: number }) {
  const s = (opts.status ?? 'all').toLowerCase();
  const k = (opts.kind ?? 'all').toLowerCase();
  const where: Prisma.CommissionWhereInput = {
    affiliateUserId: userId,
    ...(s === 'pending' ? { status: 'PENDING' } : s === 'available' ? { status: 'APPROVED', payoutId: null } : s === 'paid' ? { status: 'PAID' } : s === 'rejected' ? { status: 'REJECTED' } : {}),
    ...(k === 'initial' ? { kind: 'INITIAL' } : k === 'recurring' ? { kind: 'RECURRING' } : {}),
  };
  const [rows, total] = await Promise.all([
    prisma.commission.findMany({
      where,
      include: { referredUser: { select: { id: true, username: true } } },
      orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
      skip: (opts.page - 1) * opts.pageSize,
      take: opts.pageSize,
    }),
    prisma.commission.count({ where }),
  ]);
  return {
    items: rows.map((c) => ({
      id: c.id,
      date: c.createdAt.toISOString(),
      user: c.referredUser ? displayRef(c.referredUser) : null,
      kind: c.kind,
      level: c.level,
      ratePct: pctNumber(c.ratePct),
      base: money(c.baseAmount),
      amount: money(c.amount),
      status: c.status,
      // When a pending commission becomes withdrawable (null = waits for a manual review)
      availableAt: c.status === 'PENDING' ? (c.holdUntil?.toISOString() ?? null) : null,
      inWithdrawal: c.payoutId !== null && c.status === 'APPROVED',
    })),
    total,
    page: opts.page,
    pageSize: opts.pageSize,
  };
}