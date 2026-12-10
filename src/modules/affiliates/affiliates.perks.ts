import { createHash } from 'crypto';
import { env } from '../../config/env';
import { prisma } from '../../config/prisma';
import { ApiError } from '../../utils/api-error';
import { audit } from '../audit/audit.service';
import { assertActive, ensureProfile, loadTerms, notify, syncAchievements, AFFILIATE_HREF } from './affiliates.service';
import {
  AFFILIATE_LEVELS,
  conversionRate,
  isReservedReferralCode,
  isValidReferralCode,
  levelNumber,
  levelRange,
  normalizeReferralCode,
  startOfUtcDay,
  type AffiliateLevelName,
} from './affiliates.rules';

// Referral link + code, click tracking, notifications (bell), giveaways and certificates of the affiliate dashboard.

// ------------------------------ Referral link / code ------------------------------

/** https://<frontend>/ref/<CODE>. The frontend /ref/[code] page stores the code and sends the visitor to sign-up. */
export const referralLinkOf = (code: string) => `${env.FRONTEND_URL.replace(/\/+$/, '')}/ref/${code}`;

export async function getReferralLink(userId: string) {
  const user = await prisma.user.findUniqueOrThrow({ where: { id: userId }, select: { referralCode: true } });
  const [clicks, signups] = await Promise.all([
    prisma.referralClick.count({ where: { affiliateUserId: userId } }),
    prisma.user.count({ where: { referredById: userId, deletedAt: null } }),
  ]);
  return { code: user.referralCode, link: referralLinkOf(user.referralCode), clicks, signups, conversionRate: conversionRate(clicks, signups) };
}

/** Reason a code cannot be used, or null when it is free. `ownerId` = the affiliate asking (their own current code counts as taken). */
async function codeProblem(code: string, ownerId: string): Promise<string | null> {
  if (!isValidReferralCode(code)) return 'Use 3–20 letters, numbers, - or _';
  if (isReservedReferralCode(code)) return 'This code is reserved';
  const owner = await prisma.user.findUnique({ where: { referralCode: normalizeReferralCode(code) }, select: { id: true } });
  if (owner) return owner.id === ownerId ? 'That’s already your code' : 'This code is already taken';
  return null;
}

export async function checkReferralCode(userId: string, rawCode: string) {
  const code = normalizeReferralCode(rawCode);
  const problem = await codeProblem(code, userId);
  return { code, available: problem === null, reason: problem };
}

// "Edit your referral code" popup. Old links stop working once the code changes, because visitors arrive with the code in the URL.
export async function changeReferralCode(userId: string, rawCode: string) {
  const profile = await ensureProfile(prisma, userId);
  assertActive(profile);
  const code = normalizeReferralCode(rawCode);
  const problem = await codeProblem(code, userId);
  if (problem) throw ApiError.conflict(problem);

  const before = await prisma.user.findUniqueOrThrow({ where: { id: userId }, select: { referralCode: true } });
  try {
    await prisma.user.update({ where: { id: userId }, data: { referralCode: code } });
  } catch (err) {
    // Two affiliates picked the same code at the same moment: the unique index decided
    if ((err as { code?: string }).code === 'P2002') throw ApiError.conflict('This code is already taken');
    throw err;
  }
  await audit({ actorId: userId, action: 'affiliate.referral_code_changed', entity: 'Affiliate', entityId: userId, metadata: { from: before.referralCode, to: code } });
  return { code, link: referralLinkOf(code) };
}

// ------------------------------- Click tracking --------------------------------

/**
 * Public: the /ref/[code] page calls this when a visitor opens a referral link. One click is stored per visitor, code and day
 * (visitor = hash of IP + browser, the raw IP is never stored). `valid` tells the page whether the code exists.
 */
export async function trackClick(rawCode: string, ip: string, userAgent: string) {
  const code = normalizeReferralCode(rawCode);
  if (!/^[A-Z0-9_-]{1,32}$/.test(code)) return { ok: true, valid: false };
  const owner = await prisma.user.findUnique({ where: { referralCode: code }, select: { id: true, role: true, portals: true, isActive: true } });
  if (!owner || owner.role !== 'USER' || !owner.isActive || !owner.portals.includes('AFFILIATE')) return { ok: true, valid: false };

  const visitorHash = createHash('sha256').update(`${ip}|${userAgent}`).digest('hex');
  await prisma.referralClick.createMany({ data: [{ affiliateUserId: owner.id, visitorHash, day: startOfUtcDay(new Date()) }], skipDuplicates: true });
  return { ok: true, valid: true };
}

// ------------------------------- Notifications --------------------------------

export async function listNotifications(userId: string, limit = 30) {
  const [rows, unread] = await Promise.all([
    prisma.affiliateNotification.findMany({ where: { userId }, orderBy: { createdAt: 'desc' }, take: limit }),
    prisma.affiliateNotification.count({ where: { userId, readAt: null } }),
  ]);
  return {
    unread,
    items: rows.map((n) => ({ id: n.id, icon: n.type, title: n.title, body: n.body, href: n.href, time: n.createdAt.toISOString(), unread: n.readAt === null })),
  };
}

export async function markNotificationRead(userId: string, id: string) {
  const done = await prisma.affiliateNotification.updateMany({ where: { id, userId, readAt: null }, data: { readAt: new Date() } });
  return { ok: true, updated: done.count };
}

export async function markAllNotificationsRead(userId: string) {
  const done = await prisma.affiliateNotification.updateMany({ where: { userId, readAt: null }, data: { readAt: new Date() } });
  return { ok: true, updated: done.count };
}

// --------------------------------- Giveaways -----------------------------------

const tierOf = (raw: string): AffiliateLevelName => {
  const tier = raw.toUpperCase();
  if (!(AFFILIATE_LEVELS as readonly string[]).includes(tier)) throw ApiError.notFound('Unknown level');
  return tier as AffiliateLevelName;
};

/** One card per level: unlocked once the affiliate reached that level, plus the request already submitted for it. */
export async function listGiveaways(userId: string) {
  const known = await loadTerms(prisma, userId);
  await syncAchievements(prisma, userId, known);
  const { config, terms } = known;
  const requests = await prisma.giveawayRequest.findMany({ where: { userId } });
  const byLevel = new Map(requests.map((r) => [r.level, r]));

  return {
    level: terms.level,
    tiers: config.levels.map((l, i) => {
      const r = byLevel.get(l.level);
      return {
        tier: l.level,
        level: levelNumber(l.level),
        range: levelRange(i, config.levels),
        unlocked: levelNumber(l.level) <= levelNumber(terms.level),
        request: r ? { id: r.id, status: r.status, submittedAt: r.createdAt.toISOString() } : null,
      };
    }),
  };
}

export async function requestGiveaway(userId: string, rawTier: string, note?: string) {
  const tier = tierOf(rawTier);
  const { profile, terms } = await loadTerms(prisma, userId);
  assertActive(profile);
  if (levelNumber(tier) > levelNumber(terms.level)) throw ApiError.forbidden('This giveaway unlocks at a higher level');
  try {
    const r = await prisma.giveawayRequest.create({ data: { userId, level: tier, note: note?.trim() || null } });
    await audit({ actorId: userId, action: 'affiliate.giveaway_requested', entity: 'GiveawayRequest', entityId: r.id, metadata: { level: tier } });
    return { id: r.id, tier, status: r.status, submittedAt: r.createdAt.toISOString() };
  } catch (err) {
    if ((err as { code?: string }).code === 'P2002') throw ApiError.conflict('You already submitted a request for this giveaway');
    throw err;
  }
}

// -------------------------------- Certificates ---------------------------------

const certificateId = (tier: string, userId: string) => `PERPEYE-${tier}-${userId.replace(/-/g, '').slice(0, 8).toUpperCase()}`;

/** One certificate per level. Unlocked = the affiliate reached the level (referrals or admin). Locked ones show how far they are. */
export async function listCertificates(userId: string) {
  const known = await loadTerms(prisma, userId);
  await syncAchievements(prisma, userId, known);
  const { config, referrals, terms } = known;
  const [achievements, user] = await Promise.all([
    prisma.affiliateLevelAchievement.findMany({ where: { userId } }),
    prisma.user.findUniqueOrThrow({ where: { id: userId }, select: { id: true, username: true, email: true } }),
  ]);
  const when = new Map(achievements.map((a) => [a.level, a.reachedAt]));

  return {
    referrals,
    recipient: user.username ?? user.email.split('@')[0],
    items: config.levels.map((l, i) => {
      const unlocked = levelNumber(l.level) <= levelNumber(terms.level);
      return {
        level: levelNumber(l.level),
        tier: l.level,
        range: levelRange(i, config.levels),
        unlockAt: l.minReferrals,
        unlocked,
        issuedAt: unlocked ? (when.get(l.level)?.toISOString() ?? null) : null,
        certificateId: unlocked ? certificateId(l.level, user.id) : null,
      };
    }),
  };
}

/** Data to draw / download one certificate. Locked levels answer 403. */
export async function getCertificate(userId: string, rawTier: string) {
  const tier = tierOf(rawTier);
  const all = await listCertificates(userId);
  const item = all.items.find((c) => c.tier === tier)!;
  if (!item.unlocked) throw ApiError.forbidden(`Reach ${item.unlockAt} referrals to unlock this certificate`);
  return { ...item, recipient: all.recipient, program: 'Perpeye Affiliate Program' };
}

// Used by the admin side when a giveaway request is decided.
export const notifyGiveaway = (userId: string, title: string, body: string) => notify(prisma, userId, { type: 'giveaways', title, body, href: AFFILIATE_HREF.giveaways });