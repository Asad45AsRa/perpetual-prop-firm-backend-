import { Prisma } from '@prisma/client';
import { prisma } from '../../config/prisma';
import { logger } from '../../config/logger';
import { ApiError } from '../../utils/api-error';
import { toD } from '../../utils/decimal';
import { emailTemplates, sendEmail } from '../../services/email.service';
import { audit } from '../audit/audit.service';
import { createCommissionForPurchase } from '../affiliates/affiliates.service';
import { postLedgerEntry } from '../ledger/ledger.service';
import { createInvoice, fetchInvoiceStatus } from './plisio.client';
import { buildRuleSnapshot } from '../risk/account-rules';
import { getSetting } from '../settings/settings.service';
import { INSTANT_FUNDED_CAP, PRODUCTS, quote, type ProductKey, type ProductRules } from './checkout-products';

// The plan row a checkout product is linked to (account FK + rule version). Created on first use and never edited in place:
// changed product rules need a new rule version (see plan-versioning), so accounts keep the rules they were bought with.
async function productPlan(key: ProductKey) {
  const existing = await prisma.plan.findUnique({ where: { productKey: key } });
  if (existing) return existing;
  const p = PRODUCTS[key];
  return prisma.plan.upsert({
    where: { productKey: key },
    update: {},
    create: {
      productKey: key,
      name: p.name,
      // Variable: the purchase carries the bought size and the paid amount
      accountSize: 0,
      price: 0,
      profitTargetPct: p.profitTargetPct,
      dailyLossPct: p.dailyLossPct,
      maxDrawdownPct: p.maxDrawdownPct,
      maxLeverage: p.maxLeverage,
      grossExposureMultiple: p.grossExposureMultiple,
    },
  });
}

// Pay-what-you-choose checkout: product + whole-dollar amount (+ the Capital Your Way choices) -> Plisio invoice.
export async function createProductCheckout(userId: string, input: { product: ProductKey; amount: number; custom?: Partial<ProductRules> }) {
  const q = quote(input.product, input.amount, input.custom);
  const user = await prisma.user.findUniqueOrThrow({ where: { id: userId } });
  if (!user.emailVerified) throw ApiError.forbidden('Please verify your email before buying');

  if (input.product === 'INSTANT') {
    // Active funded capital (other funded accounts included) may not go above the cap
    const funded = await prisma.tradingAccount.aggregate({ where: { userId, stage: 'FUNDED', status: 'ACTIVE' }, _sum: { startingBalance: true } });
    const current = toD(funded._sum.startingBalance ?? 0);
    if (current.plus(q.fundingAmount).gt(INSTANT_FUNDED_CAP)) {
      throw ApiError.unprocessable('FUNDED_CAPITAL_CAP', `Instant accounts are limited to $${INSTANT_FUNDED_CAP.toLocaleString('en-US')} of active funded capital in total`, {
        cap: INSTANT_FUNDED_CAP,
        current: current.toString(),
        requested: q.fundingAmount,
      });
    }
  }

  const plan = await productPlan(input.product);
  const purchase = await prisma.purchase.create({
    data: {
      userId,
      planId: plan.id,
      amount: q.amount,
      currency: 'USD',
      accountSize: q.fundingAmount,
      customRules: input.product === 'CUSTOM' ? { ...q.rules, multiplier: q.multiplier } : Prisma.JsonNull,
    },
  });

  const invoice = await createInvoice({
    orderNumber: purchase.id,
    orderName: `${q.name} · $${q.fundingAmount.toLocaleString('en-US')} account`,
    amountUsd: String(q.amount),
    email: user.email,
  });
  await prisma.purchase.update({ where: { id: purchase.id }, data: { plisioTxnId: invoice.txnId, plisioInvoiceUrl: invoice.invoiceUrl } });
  return { purchaseId: purchase.id, invoiceUrl: invoice.invoiceUrl, quote: q };
}

// Step 1: the customer chooses a plan and gets a Plisio invoice link.
export async function createCheckout(userId: string, planId: string) {
  const [user, plan] = await Promise.all([
    prisma.user.findUniqueOrThrow({ where: { id: userId } }),
    prisma.plan.findUnique({ where: { id: planId } }),
  ]);
  if (!plan || !plan.isActive) throw ApiError.notFound('Plan not available');
  if (!user.emailVerified) throw ApiError.forbidden('Please verify your email before buying');

  const purchase = await prisma.purchase.create({
    data: { userId, planId, amount: plan.price, currency: 'USD' },
  });

  const invoice = await createInvoice({
    orderNumber: purchase.id,
    orderName: `${plan.name} challenge`,
    amountUsd: plan.price.toString(),
    email: user.email,
  });

  await prisma.purchase.update({
    where: { id: purchase.id },
    data: { plisioTxnId: invoice.txnId, plisioInvoiceUrl: invoice.invoiceUrl },
  });

  return { purchaseId: purchase.id, invoiceUrl: invoice.invoiceUrl };
}

// Called by the Plisio webhook AND by the stale-payment job.
// Safe to call many times: one purchase can create only one account.
export async function syncPurchaseWithPlisio(purchaseId: string) {
  const purchase = await prisma.purchase.findUnique({ where: { id: purchaseId } });
  if (!purchase || !purchase.plisioTxnId) return;
  if (purchase.status === 'PAID') return;

  const status = await fetchInvoiceStatus(purchase.plisioTxnId);
  logger.info({ purchaseId, status }, 'Plisio status checked');

  if (status === 'completed') {
    await activatePurchase(purchaseId);
  } else if (status === 'expired') {
    await prisma.purchase.update({ where: { id: purchaseId }, data: { status: 'EXPIRED' } });
  } else if (status === 'mismatch') {
    // Wrong amount paid: a human must decide
    await prisma.purchase.update({ where: { id: purchaseId }, data: { status: 'NEEDS_REVIEW' } });
  } else if (status === 'error' || status === 'cancelled') {
    await prisma.purchase.update({ where: { id: purchaseId }, data: { status: 'FAILED' } });
  }
}

// Test challenge (never in production, see the route): gives the user a challenge account without a payment,
// through the same activation as a paid purchase (same rule snapshot, deposit and email). One per user:
// calling again returns the existing account.
export const TEST_CHALLENGE_SIZE = 100_000;

export async function grantTestChallenge(userId: string) {
  const existing = await prisma.tradingAccount.findFirst({
    where: { userId, purchase: { amount: 0 } },
    include: { plan: { select: { name: true } } },
  });
  if (existing) return { account: existing, created: false };

  const plan = await prisma.plan.findFirst({ where: { accountSize: TEST_CHALLENGE_SIZE, isActive: true } });
  if (!plan) throw ApiError.notFound(`No active $${TEST_CHALLENGE_SIZE / 1000}K plan to create a test challenge from`);

  // A $0 purchase marks the account as a test challenge (and keeps purchaseId unique per account)
  const purchase = await prisma.purchase.create({ data: { userId, planId: plan.id, amount: 0, currency: 'USD' } });
  await activatePurchase(purchase.id);
  await audit({ actorId: userId, action: 'payment.test_challenge', entity: 'Purchase', entityId: purchase.id });

  const account = await prisma.tradingAccount.findUniqueOrThrow({ where: { purchaseId: purchase.id }, include: { plan: { select: { name: true } } } });
  return { account, created: true };
}

// Marks the purchase paid and creates the trading account, exactly once.
async function activatePurchase(purchaseId: string) {
  const created = await prisma.$transaction(async (tx) => {
    // Lock the purchase row so two simultaneous callbacks cannot both pass
    await tx.$queryRaw`SELECT id FROM "Purchase" WHERE id = ${purchaseId}::uuid FOR UPDATE`;
    const purchase = await tx.purchase.findUniqueOrThrow({ where: { id: purchaseId }, include: { plan: true } });
    if (purchase.status === 'PAID') return null; // already activated

    await tx.purchase.update({ where: { id: purchaseId }, data: { status: 'PAID', paidAt: new Date() } });

    // purchaseId is UNIQUE on TradingAccount: a second account is impossible
    const payoutConfig = await getSetting('payout');
    // Checkout products: the bought size, the product's stage (Instant = funded at once) and the chosen rules (Capital Your Way)
    const product = purchase.plan.productKey ? PRODUCTS[purchase.plan.productKey as ProductKey] : null;
    const size = purchase.accountSize ?? purchase.plan.accountSize;
    const stage = product && !product.challenge ? 'FUNDED' : 'CHALLENGE';
    const custom = purchase.customRules as (ProductRules & { multiplier: number }) | null;
    const rulesPlan = custom
      ? {
          ...purchase.plan,
          profitTargetPct: new Prisma.Decimal(custom.profitTargetPct),
          dailyLossPct: new Prisma.Decimal(custom.dailyLossPct),
          maxDrawdownPct: new Prisma.Decimal(custom.maxDrawdownPct),
        }
      : purchase.plan;
    const splitPct = custom?.profitSplitPct ?? product?.profitSplitPct ?? payoutConfig.profitSplitPct;
    const account = await tx.tradingAccount.create({
      data: {
        userId: purchase.userId,
        planId: purchase.planId,
        purchaseId: purchase.id,
        stage,
        // Immutable rule snapshot (Risk V5.1 RE-03): later plan edits never change this account
        ruleSnapshot: buildRuleSnapshot(rulesPlan, size, stage, splitPct),
        startingBalance: size,
        highWaterMark: size,
        dayStartBalance: size,
        dayStartEquity: size,
      },
    });
    await postLedgerEntry(tx, {
      accountId: account.id,
      type: 'DEPOSIT',
      amount: toD(size),
      refType: 'purchase',
      refId: purchase.id,
      idempotencyKey: `purchase:${purchase.id}:deposit`,
      description: stage === 'FUNDED' ? 'Instant funded account activation' : 'Challenge account activation',
    });
    await createCommissionForPurchase(tx, purchase.id);
    await audit({ action: 'payment.activated', entity: 'Purchase', entityId: purchase.id, metadata: { accountId: account.id } }, tx);

    return { userId: purchase.userId, planName: purchase.plan.name };
  });

  if (created) {
    const user = await prisma.user.findUniqueOrThrow({ where: { id: created.userId } });
    await sendEmail({ to: user.email, ...emailTemplates.challengeActivated(created.planName) });
  }
}

export async function listMyPurchases(userId: string) {
  return prisma.purchase.findMany({
    where: { userId },
    include: { plan: { select: { name: true } } },
    orderBy: { createdAt: 'desc' },
  });
}
