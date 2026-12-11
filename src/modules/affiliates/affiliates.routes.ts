import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { prisma } from '../../config/prisma';
import { getAccess, requireCustomer, requirePortal } from '../../middleware/auth';
import { ApiError } from '../../utils/api-error';
import { parse } from '../../utils/validate';
import { audit } from '../audit/audit.service';
import { getCommissionSummary, getEarnings, getLeaderboard, getOverview, listCommissions, listReferrals } from './affiliates.dashboard';
import * as payouts from './ffiliates.payouts';
import * as perks from './affiliates.perks';
import { RANGES } from './affiliates.rules';
import { ensureProfile, getAffiliateSummary, syncAchievements } from './affiliates.service';

const paging = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(10),
});
const range = z.enum(RANGES).default('30d');


const writeLimit = { config: { rateLimit: { max: 10, timeWindow: '1 minute' } } };
const publicLimit = { config: { rateLimit: { max: 60, timeWindow: '1 minute' } } };

// /api/v1/affiliates. Sign-in and the profile (username, avatar, leaderboard visibility, devices) are the existing /auth routes.
// Every dashboard route below uses the existing portal guard: only a signed-in customer with the AFFILIATE portal gets in.
export async function affiliateRoutes(app: FastifyInstance) {
  const affiliate = { preHandler: requirePortal('AFFILIATE') };

  // Affiliate join flow (/affiliates/join on the frontend): adds the AFFILIATE portal.
  // Already signed-in customer joins (new people use /auth/email/start with portal AFFILIATE).
  app.post('/join', { preHandler: requireCustomer }, async (req, reply) => {
    const access = await getAccess(req, reply);
    if (access.portals.includes('AFFILIATE')) return { portals: access.portals, alreadyJoined: true };
    const me = await prisma.user.findUniqueOrThrow({ where: { id: req.user!.id }, select: { portalsManagedByAdmin: true } });
    if (me.portalsManagedByAdmin) throw ApiError.forbidden('Affiliate access for this account is managed by support');

    const user = await prisma.user.update({
      where: { id: req.user!.id },
      data: { portals: { push: 'AFFILIATE' } },
      select: { portals: true },
    });
    await ensureProfile(prisma, req.user!.id);
    await audit({ actorId: req.user!.id, action: 'affiliate.joined', entity: 'User', entityId: req.user!.id });
    return { portals: user.portals, alreadyJoined: false };
  });

  // ----- Public: referral link visit (called by the frontend /ref/[code] page) -----
  app.post('/clicks', publicLimit, async (req) => {
    const { code } = parse(z.object({ code: z.string().trim().min(1).max(32) }), req.body);
    return perks.trackClick(code, req.ip, String(req.headers['user-agent'] ?? ''));
  });

  // ----- Overview -----
  app.get('/me', affiliate, async (req) => getAffiliateSummary(req.user!.id));
  app.get('/overview', affiliate, async (req) => getOverview(req.user!.id));
  app.get('/earnings', affiliate, async (req) => getEarnings(req.user!.id, parse(z.object({ range }), req.query).range));
  app.get('/leaderboard', affiliate, async (req) => {
    const q = parse(z.object({ period: z.enum(RANGES).default('30d') }).merge(paging.extend({ pageSize: z.coerce.number().int().min(1).max(100).default(6) })), req.query);
    return getLeaderboard(req.user!.id, { period: q.period, page: q.page, pageSize: q.pageSize });
  });

  // ----- Referrals + link -----
  app.get('/referrals', affiliate, async (req) => {
    const q = parse(z.object({ status: z.string().optional() }).merge(paging), req.query);
    const s = (q.status ?? 'all').toLowerCase();
    return listReferrals(req.user!.id, { status: s === 'active' || s === 'pending' ? s : 'all', page: q.page, pageSize: q.pageSize });
  });
  app.get('/referral-link', affiliate, async (req) => perks.getReferralLink(req.user!.id));
  app.get('/referral-link/availability', affiliate, async (req) =>
    perks.checkReferralCode(req.user!.id, parse(z.object({ code: z.string().trim().min(1).max(40) }), req.query).code),
  );
  app.patch('/referral-link', { preHandler: requirePortal('AFFILIATE'), ...writeLimit }, async (req) =>
    perks.changeReferralCode(req.user!.id, parse(z.object({ code: z.string().trim().min(1).max(40) }), req.body).code),
  );

  // ----- Commissions -----
  app.get('/commissions/summary', affiliate, async (req) => getCommissionSummary(req.user!.id));
  app.get('/commissions', affiliate, async (req) => {
    const q = parse(z.object({ status: z.string().optional(), kind: z.string().optional() }).merge(paging), req.query);
    return listCommissions(req.user!.id, q);
  });

  // ----- Payouts -----
  app.get('/payouts/summary', affiliate, async (req) => payouts.getPayoutSummary(req.user!.id));
  app.get('/payouts', affiliate, async (req) => {
    const q = parse(z.object({ status: z.string().optional() }).merge(paging.extend({ pageSize: z.coerce.number().int().min(1).max(100).default(7) })), req.query);
    return payouts.listMyPayouts(req.user!.id, q);
  });
  app.put('/payouts/wallet', { preHandler: requirePortal('AFFILIATE'), ...writeLimit }, async (req) =>
    payouts.saveWallet(req.user!.id, parse(z.object({ address: z.string().trim().min(10).max(80) }), req.body).address),
  );
  app.post('/payouts/withdraw', { preHandler: requirePortal('AFFILIATE'), ...writeLimit }, async (req, reply) => {
    const result = await payouts.requestWithdrawal(req.user!.id);
    return reply.status(201).send(result);
  });

  // ----- Giveaways + certificates -----
  app.get('/giveaways', affiliate, async (req) => perks.listGiveaways(req.user!.id));
  app.post('/giveaways/:tier/request', { preHandler: requirePortal('AFFILIATE'), ...writeLimit }, async (req, reply) => {
    const { tier } = parse(z.object({ tier: z.string().min(3).max(10) }), req.params);
    const { note } = parse(z.object({ note: z.string().trim().max(500).optional() }), req.body ?? {});
    return reply.status(201).send(await perks.requestGiveaway(req.user!.id, tier, note));
  });
  app.get('/certificates', affiliate, async (req) => perks.listCertificates(req.user!.id));
  app.get('/certificates/:tier', affiliate, async (req) => perks.getCertificate(req.user!.id, parse(z.object({ tier: z.string().min(3).max(10) }), req.params).tier));

  // ----- Notifications (bell) -----
  app.get('/notifications', affiliate, async (req) => {
    await syncAchievements(prisma, req.user!.id);
    return perks.listNotifications(req.user!.id, parse(z.object({ limit: z.coerce.number().int().min(1).max(100).default(30) }), req.query).limit);
  });
  app.post('/notifications/read-all', affiliate, async (req) => perks.markAllNotificationsRead(req.user!.id));
  app.post('/notifications/:id/read', affiliate, async (req) => perks.markNotificationRead(req.user!.id, parse(z.object({ id: z.string().uuid() }), req.params).id));
}