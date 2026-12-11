import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requireAccess } from '../../middleware/auth';
import { parse } from '../../utils/validate';
import * as admin from './affiliates.admin';
import * as payouts from './ffiliates.payouts';
import { AFFILIATE_LEVELS } from './affiliates.rules';

const paging = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(25),
});
const idParams = z.object({ id: z.string().uuid() });
const reason = z.object({ reason: z.string().trim().min(3).max(500) });
const pct = z.number().min(0).max(100).multipleOf(0.0001);

// Registered inside adminRoutes (prefix /api/v1/admin), so the existing "authenticate" hook already ran.
// Access uses the existing RBAC sections: "affiliates" (affiliates, referrals, commissions, giveaways) and
// "affiliate-payouts" (+ the special right payout.approve for anything that moves money).
export async function adminAffiliateRoutes(app: FastifyInstance) {
  const view = { preHandler: requireAccess('affiliates') };
  const manage = { preHandler: requireAccess('affiliates', 'manage') };
  const payoutView = { preHandler: requireAccess('affiliate-payouts') };
  const payoutDecide = { preHandler: requireAccess('affiliate-payouts', 'manage', 'payout.approve') };

  // ------------------------------ Affiliates ------------------------------
  app.get('/affiliates', view, async (req) =>
    admin.listAffiliates(parse(z.object({ search: z.string().optional(), status: z.string().optional(), fraudFlags: z.string().optional(), facet: z.string().optional() }).merge(paging), req.query)),
  );
  app.get('/affiliates/export', view, async () => admin.exportAffiliates());
  app.get('/affiliates/:id', view, async (req) => admin.getAffiliate(parse(idParams, req.params).id));

  // "Add Affiliate"
  app.post('/affiliates', manage, async (req, reply) => {
    const body = parse(
      z.object({
        name: z.string().trim().min(1).max(80),
        email: z.string().trim().toLowerCase().email().max(254),
        code: z.string().trim().min(3).max(20),
        commission: pct.nullable().optional(),
        holdDays: z.number().int().min(0).max(365).nullable().optional(),
        status: z.enum(['active', 'suspended']).optional(),
      }),
      req.body,
    );
    
    return reply.status(201).send(await admin.createAffiliate(body, req.user!.id));
  });

  // Edit: commission % (first purchase), recurring % (renewals), hold days, forced level, name, status.
  // null = back to the standard value. Unknown keys sent by the generic admin form are ignored.
  app.patch('/affiliates/:id', manage, async (req) => {
    const body = parse(
      z.object({
        name: z.string().trim().min(1).max(80).optional(),
        commission: pct.nullable().optional(),
        recurring: pct.nullable().optional(),
        holdDays: z.number().int().min(0).max(365).nullable().optional(),
        level: z.enum(AFFILIATE_LEVELS).nullable().optional(),
        status: z.enum(['active', 'suspended']).optional(),
        reason: z.string().trim().max(500).optional(),
        ifVersion: z.number().int().optional(),
      }),
      req.body,
    );
    return admin.updateAffiliate(parse(idParams, req.params).id, body, req.user!.id);
  });

  app.post('/affiliates/:id/suspend', manage, async (req) => {
    await admin.setAffiliateStatus(parse(idParams, req.params).id, 'suspended', parse(reason, req.body).reason, req.user!.id);
    return { ok: true };
  });
  app.post('/affiliates/:id/restore', manage, async (req) => {
    await admin.setAffiliateStatus(parse(idParams, req.params).id, 'active', undefined, req.user!.id);
    return { ok: true };
  });

  // ------------------------------ Referrals ------------------------------
  app.get('/referrals', view, async (req) =>
    admin.listReferralsAdmin(parse(z.object({ affiliateId: z.string().uuid().optional(), status: z.string().optional() }).merge(paging), req.query)),
  );

  // ------------------------------ Commissions ------------------------------
  app.get('/commissions', payoutView, async (req) =>
    admin.listCommissionsAdmin(
      parse(
        z.object({
          affiliateId: z.string().uuid().optional(),
          status: z.string().optional(),
          kind: z.string().optional(),
          flagged: z.enum(['true', 'false']).optional().transform((v) => v === 'true'),
        }).merge(paging),
        req.query,
      ),
    ),
  );
  app.patch('/commissions/:id', payoutDecide, async (req) => {
    const body = parse(
      z.object({ status: z.enum(['APPROVED', 'REJECTED', 'PAID']).optional(), reason: z.string().trim().max(500).optional(), clearFlag: z.boolean().optional() }).refine((v) => v.status || v.clearFlag, 'Nothing to change'),
      req.body,
    );
    return admin.updateCommissionAdmin(parse(idParams, req.params).id, body, req.user!.id);
  });

  // ------------------------------ Affiliate payouts ------------------------------
  app.get('/affiliate-payouts', payoutView, async (req) =>
    payouts.listPayoutsForAdmin(parse(z.object({ status: z.string().optional(), network: z.string().optional(), affiliateId: z.string().uuid().optional() }).merge(paging), req.query)),
  );
  app.get('/affiliate-payouts/export', payoutView, async () => payouts.listPayoutsForAdmin({ page: 1, pageSize: 5000 }).then(({ items }) => ({ items })));
  app.get('/affiliate-payouts/:id', payoutView, async (req) => payouts.getPayoutForAdmin(parse(idParams, req.params).id));
  app.post('/affiliate-payouts/:id/approve', payoutDecide, async (req) => {
    await payouts.approveAffiliatePayout(parse(idParams, req.params).id, req.user!.id);
    return { ok: true };
  });
  app.post('/affiliate-payouts/:id/reject', payoutDecide, async (req) => {
    await payouts.rejectAffiliatePayout(parse(idParams, req.params).id, req.user!.id, parse(reason, req.body).reason);
    return { ok: true };
  });
  app.post('/affiliate-payouts/:id/paid', payoutDecide, async (req) => {
    await payouts.markAffiliatePayoutPaid(parse(idParams, req.params).id, req.user!.id, parse(z.object({ txHash: z.string().trim().min(10).max(128) }), req.body).txHash);
    return { ok: true };
  });

  // ------------------------------ Giveaway requests ------------------------------
  app.get('/giveaway-requests', view, async (req) => admin.listGiveawayRequests(parse(z.object({ status: z.string().optional() }).merge(paging), req.query)));
  for (const [action, to] of [['approve', 'APPROVED'], ['reject', 'REJECTED'], ['fulfill', 'FULFILLED']] as const) {
    app.post(`/giveaway-requests/:id/${action}`, manage, async (req) => {
      const note = parse(z.object({ note: z.string().trim().max(500).optional() }), req.body ?? {}).note;
      return admin.decideGiveawayRequest(parse(idParams, req.params).id, to, req.user!.id, note);
    });
  }
}