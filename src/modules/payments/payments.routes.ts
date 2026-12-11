import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { env, isProd } from '../../config/env';
import { prisma } from '../../config/prisma';
import { requirePortal } from '../../middleware/auth';
import { ApiError } from '../../utils/api-error';
import { parse } from '../../utils/validate';
import { verifyPlisioSignature } from './plisio.client';
import * as service from './payments.service';
import { CUSTOM_MULTIPLIER_RANGE, CUSTOM_OPTIONS, FEE_STEP, INSTANT_FUNDED_CAP, MAX_ACCOUNT_SIZE, PAYMENT_MAX, PAYMENT_MIN, PRODUCTS, PRODUCT_KEYS, maxFeeFor, quote } from './checkout-products';

const productBody = z.object({
  product: z.enum(PRODUCT_KEYS as [string, ...string[]]).transform((v) => v as (typeof PRODUCT_KEYS)[number]),
  amount: z.number(),
  custom: z
    .object({ profitTargetPct: z.number(), dailyLossPct: z.number(), maxDrawdownPct: z.number(), profitSplitPct: z.number() })
    .partial()
    .optional(),
});

export async function paymentRoutes(app: FastifyInstance) {
  // Public: the products that can be bought now (disabled ones are left out), fee range / step, limits, Capital Your Way options
  app.get('/products', async () => ({
    payment: { min: PAYMENT_MIN, max: PAYMENT_MAX, step: FEE_STEP, currency: 'USD', wholeDollars: FEE_STEP === 1 },
    maxAccountSize: MAX_ACCOUNT_SIZE,
    instantFundedCap: INSTANT_FUNDED_CAP,
    products: Object.values(PRODUCTS)
      .filter((p) => p.enabled)
      .map((p) => ({
        key: p.key,
        version: p.version,
        name: p.name,
        multiplier: p.key === 'CUSTOM' ? CUSTOM_MULTIPLIER_RANGE : p.multiplier,
        // Highest fee that stays inside the account ceiling (Capital Your Way: it depends on the choices, the quote returns it)
        maxFee: p.key === 'CUSTOM' ? { min: maxFeeFor(CUSTOM_MULTIPLIER_RANGE.max), max: maxFeeFor(CUSTOM_MULTIPLIER_RANGE.min) } : maxFeeFor(p.multiplier),
        challenge: p.challenge,
        stage: p.challenge ? 'CHALLENGE' : 'FUNDED',
        rules: { profitTargetPct: p.profitTargetPct, dailyLossPct: p.dailyLossPct, maxDrawdownPct: p.maxDrawdownPct, profitSplitPct: p.profitSplitPct, minTradingDays: 0 },
        exposure: { grossExposureMultiple: p.grossExposureMultiple, maxLeverage: p.maxLeverage },
      })),
    customOptions: PRODUCTS.CUSTOM.enabled ? CUSTOM_OPTIONS : null,
  }));

  // Public: what a choice buys (capital, rules, floors). The checkout re-computes it, so the client cannot change the price.
  app.post('/quote', async (req) => {
    const body = parse(productBody, req.body);
    return quote(body.product, body.amount, body.custom);
  });

  // Checkout: { product, amount, custom? } (pay what you choose) or { planId } (classic fixed plan)
  app.post('/checkout', { preHandler: requirePortal('TRADER') }, async (req) => {
    const raw = (req.body ?? {}) as Record<string, unknown>;
    if ('product' in raw) return service.createProductCheckout(req.user!.id, parse(productBody, raw));
    const { planId } = parse(z.object({ planId: z.string().uuid() }), raw);
    return service.createCheckout(req.user!.id, planId);
  });

  app.get('/purchases', { preHandler: requirePortal('TRADER') }, async (req) => service.listMyPurchases(req.user!.id));

  // Free $100K test challenge for local / staging testing. Not available in production.
  app.post('/test-challenge', { preHandler: requirePortal('TRADER') }, async (req, reply) => {
    if (isProd) throw ApiError.notFound('Route not found');
    const { account, created } = await service.grantTestChallenge(req.user!.id);
    return reply.status(created ? 201 : 200).send(account);
  });

  // Plisio webhook (public URL, protected by signature + server-side re-check)
  app.post('/plisio/callback', async (req) => {
    const body = (req.body ?? {}) as Record<string, unknown>;

    if (!verifyPlisioSignature(body, env.PLISIO_API_KEY)) {
      throw ApiError.badRequest('Invalid signature');
    }

    const orderNumber = String(body.order_number ?? '');
    const purchase = await prisma.purchase.findUnique({ where: { id: orderNumber } }).catch(() => null);
    if (purchase) await service.syncPurchaseWithPlisio(purchase.id);

    // Always answer 200 once the signature is valid so Plisio stops retrying
    return { ok: true };
  });
}
