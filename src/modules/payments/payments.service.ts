import { Prisma } from '@prisma/client';
import { freeCheckout } from '../../config/env';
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
import {
  INSTANT_FUNDED_CAP,
  PRODUCTS,
  assertAccountSize,
  provisioningFrom,
  quote,
  type ProductKey,
  type ProductRules,
  type ProductSnapshot,
} from './checkout-products';
import type { Plan, Prisma as P } from '@prisma/client';
import type { Tx } from '../../config/prisma';

// The plan row of one product VERSION (account FK + rule version, CHK-06). Created on first use from the accepted snapshot and
// never edited: a product change gets a new version and so a new row, existing accounts keep the row they were bought with.
async function productPlan(snap: ProductSnapshot) {
  const where = { productKey_productVersion: { productKey: snap.product, productVersion: snap.version } };
  const existing = await prisma.plan.findUnique({ where });
  if (existing) return existing;
  return prisma.plan.upsert({
    where,
    update: {},
    create: {
      productKey: snap.product,
      productVersion: snap.version,
      name: snap.name,
      // Variable: the purchase carries the bought size and the paid amount
      accountSize: 0,
      price: 0,
      profitTargetPct: PRODUCTS[snap.product].profitTargetPct,
      dailyLossPct: PRODUCTS[snap.product].dailyLossPct,
      maxDrawdownPct: PRODUCTS[snap.product].maxDrawdownPct,
      maxLeverage: snap.maxLeverage,
      grossExposureMultiple: snap.grossExposureMultiple,
      ruleVersion: snap.version,
    },
  });
}

/** Active funded capital of a trader (the Instant cap counts every ACTIVE funded account). */
async function fundedCapitalOf(db: Tx | typeof prisma, userId: string) {
  const funded = await db.tradingAccount.aggregate({ where: { userId, stage: 'FUNDED', status: 'ACTIVE' }, _sum: { startingBalance: true } });
  return toD(funded._sum.startingBalance ?? 0);
}

function fundedCapError(current: string, requested: number) {
  return ApiError.unprocessable('FUNDED_CAPITAL_CAP', `Instant accounts are limited to $${INSTANT_FUNDED_CAP.toLocaleString('en-US')} of active funded capital in total`, {
    cap: INSTANT_FUNDED_CAP,
    current,
    requested,
  });
}

// Pay-what-you-choose checkout: product + fee (+ the Capital Your Way choices) -> purchase with the FROZEN accepted quote -> invoice.
// The price, size and rules are always computed here; nothing the browser shows is trusted.
export async function createProductCheckout(userId: string, input: { product: ProductKey; amount: number; custom?: Partial<ProductRules> }) {
  const q = quote(input.product, input.amount, input.custom);
  const user = await prisma.user.findUniqueOrThrow({ where: { id: userId } });
  if (!user.emailVerified) throw ApiError.forbidden('Please verify your email before buying');

  // Early, friendly check; the binding check runs again under the per-user lock at activation (CHK-05)
  if (q.stage === 'FUNDED') {
    const current = await fundedCapitalOf(prisma, userId);
    if (current.plus(q.fundingAmount).gt(INSTANT_FUNDED_CAP)) throw fundedCapError(current.toString(), q.fundingAmount);
  }

  const plan = await productPlan(q.snapshot);
  const purchase = await prisma.purchase.create({
    data: {
      userId,
      planId: plan.id,
      // Free checkout (testing): nothing is paid, so $0 is recorded and no affiliate commission is created
      amount: freeCheckout ? 0 : q.amount,
      currency: 'USD',
      accountSize: q.fundingAmount,
      productSnapshot: q.snapshot as unknown as P.InputJsonObject,
    },
  });

  if (freeCheckout) {
    // Same activation as a confirmed payment: size, stage, rule snapshot, ledger deposit, email, exactly once
    const outcome = await activatePurchase(purchase.id);
    await audit({ actorId: userId, action: 'payment.free_checkout', entity: 'Purchase', entityId: purchase.id, metadata: { product: input.product, version: q.version, amount: q.amount, accountSize: q.fundingAmount } });
    if (outcome?.kind === 'blocked') {
      if (outcome.reason === 'FUNDED_CAPITAL_CAP') throw fundedCapError(outcome.current ?? '0', q.fundingAmount);
      throw ApiError.unprocessable(outcome.reason, 'The account could not be created; the purchase is kept for review');
    }
    const account = await prisma.tradingAccount.findUniqueOrThrow({ where: { purchaseId: purchase.id }, include: { plan: { select: { name: true } } } });
    return { purchaseId: purchase.id, free: true as const, account, quote: q };
  }

  const invoice = await createInvoice({
    orderNumber: purchase.id,
    orderName: `${q.name} · $${q.fundingAmount.toLocaleString('en-US')} account`,
    amountUsd: String(q.amount),
    email: user.email,
  });
  await prisma.purchase.update({ where: { id: purchase.id }, data: { plisioTxnId: invoice.txnId, plisioInvoiceUrl: invoice.invoiceUrl } });
  return { purchaseId: purchase.id, free: false as const, invoiceUrl: invoice.invoiceUrl, quote: q };
}

// Legacy fixed-plan checkout ({ planId }). Only approved fixed plans (CHK-07): active, not a product placeholder row, a real
// size and price, inside the per-account ceiling. Activation applies the same caps again.
export async function createCheckout(userId: string, planId: string) {
  const [user, plan] = await Promise.all([
    prisma.user.findUniqueOrThrow({ where: { id: userId } }),
    prisma.plan.findUnique({ where: { id: planId } }),
  ]);
  if (!plan || !plan.isActive) throw ApiError.notFound('Plan not available');
  if (plan.productKey) throw ApiError.unprocessable('PLAN_NOT_AVAILABLE', 'This plan is sold through the product checkout ({ product, amount })');
  if (!(toD(plan.accountSize).gt(0) && toD(plan.price).gt(0))) throw ApiError.unprocessable('PLAN_NOT_AVAILABLE', 'This plan has no valid size or price');
  assertAccountSize(toD(plan.accountSize).toNumber());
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

type Provision = {
  size: P.Decimal | number;
  stage: 'CHALLENGE' | 'FUNDED';
  splitPct: P.Decimal.Value;
  rulesPlan: Plan;
};

// What a purchase provisions. Product purchases: ONLY the frozen accepted snapshot (CHK-06). Classic plans: the plan row.
// Product purchases made before snapshots existed fall back to the product definition they were linked to.
function provisionOf(purchase: P.PurchaseGetPayload<{ include: { plan: true } }>, defaultSplit: P.Decimal.Value): Provision {
  const snap = purchase.productSnapshot as unknown as ProductSnapshot | null;
  if (snap && typeof snap === 'object' && snap.product) {
    const p = provisioningFrom(snap);
    const D = (v: number) => new Prisma.Decimal(v);
    return {
      size: p.size,
      stage: p.stage,
      splitPct: p.profitSplitPct,
      rulesPlan: {
        ...purchase.plan,
        ruleVersion: snap.version,
        profitTargetPct: D(p.rules.profitTargetPct),
        dailyLossPct: D(p.rules.dailyLossPct),
        maxDrawdownPct: D(p.rules.maxDrawdownPct),
        maxLeverage: p.rules.maxLeverage,
        grossExposureMultiple: p.rules.grossExposureMultiple,
      },
    };
  }
  const product = purchase.plan.productKey ? PRODUCTS[purchase.plan.productKey as ProductKey] : null;
  const custom = purchase.customRules as (ProductRules & { multiplier: number }) | null;
  return {
    size: purchase.accountSize ?? purchase.plan.accountSize,
    stage: product && !product.challenge ? 'FUNDED' : 'CHALLENGE',
    splitPct: custom?.profitSplitPct ?? product?.profitSplitPct ?? defaultSplit,
    rulesPlan: custom
      ? {
          ...purchase.plan,
          profitTargetPct: new Prisma.Decimal(custom.profitTargetPct),
          dailyLossPct: new Prisma.Decimal(custom.dailyLossPct),
          maxDrawdownPct: new Prisma.Decimal(custom.maxDrawdownPct),
        }
      : purchase.plan,
  };
}

type Activation = { kind: 'created'; userId: string; planName: string } | { kind: 'blocked'; reason: string; current?: string } | null;

// Marks the purchase paid and creates the trading account, exactly once.
// Locks: the purchase row (two callbacks for one purchase) and then the trader's user row (two DIFFERENT purchases of one trader
// are activated one after the other), so the capital caps below cannot be raced (CHK-05). A purchase that would break a cap does
// not create an account: it becomes NEEDS_REVIEW (paid, held for a human decision) and is never re-activated automatically.
export async function activatePurchase(purchaseId: string): Promise<Activation> {
  const outcome = await prisma.$transaction(async (tx): Promise<Activation> => {
    await tx.$queryRaw`SELECT id FROM "Purchase" WHERE id = ${purchaseId}::uuid FOR UPDATE`;
    const purchase = await tx.purchase.findUniqueOrThrow({ where: { id: purchaseId }, include: { plan: true } });
    if (purchase.status === 'PAID' || purchase.status === 'NEEDS_REVIEW') return null; // already decided
    await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${purchase.userId}::uuid FOR UPDATE`;

    const payoutConfig = await getSetting('payout');
    const hold = async (reason: string, details: P.InputJsonObject) => {
      await tx.purchase.update({ where: { id: purchaseId }, data: { status: 'NEEDS_REVIEW' } });
      await audit({ action: 'payment.activation_held', entity: 'Purchase', entityId: purchaseId, metadata: { reason, ...details } }, tx);
      logger.warn({ purchaseId, reason, ...details }, 'Purchase held for review instead of creating an account');
      return { kind: 'blocked' as const, reason, current: typeof details.current === 'string' ? details.current : undefined };
    };

    let prov: Provision;
    try {
      prov = provisionOf(purchase, payoutConfig.profitSplitPct);
      assertAccountSize(toD(prov.size).toNumber());
    } catch (err) {
      return hold(err instanceof ApiError ? err.code : 'INVALID_PROVISIONING', { size: String(purchase.accountSize ?? purchase.plan.accountSize) });
    }
    if (prov.stage === 'FUNDED') {
      const current = await fundedCapitalOf(tx, purchase.userId);
      if (current.plus(toD(prov.size)).gt(INSTANT_FUNDED_CAP)) {
        return hold('FUNDED_CAPITAL_CAP', { cap: INSTANT_FUNDED_CAP, current: current.toString(), requested: toD(prov.size).toString() });
      }
    }

    await tx.purchase.update({ where: { id: purchaseId }, data: { status: 'PAID', paidAt: new Date() } });
    // purchaseId is UNIQUE on TradingAccount: a second account is impossible
    const account = await tx.tradingAccount.create({
      data: {
        userId: purchase.userId,
        planId: purchase.planId,
        purchaseId: purchase.id,
        stage: prov.stage,
        // Immutable rule snapshot (Risk V5.1 RE-03): later plan / product edits never change this account
        ruleSnapshot: buildRuleSnapshot(prov.rulesPlan, prov.size, prov.stage, prov.splitPct),
        startingBalance: prov.size,
        highWaterMark: prov.size,
        dayStartBalance: prov.size,
        dayStartEquity: prov.size,
      },
    });
    await postLedgerEntry(tx, {
      accountId: account.id,
      type: 'DEPOSIT',
      amount: toD(prov.size),
      refType: 'purchase',
      refId: purchase.id,
      idempotencyKey: `purchase:${purchase.id}:deposit`,
      description: prov.stage === 'FUNDED' ? 'Instant funded account activation' : 'Challenge account activation',
    });
    await createCommissionForPurchase(tx, purchase.id);
    await audit({ action: 'payment.activated', entity: 'Purchase', entityId: purchase.id, metadata: { accountId: account.id } }, tx);

    return { kind: 'created', userId: purchase.userId, planName: purchase.plan.name };
  });

  if (outcome?.kind === 'created') {
    const user = await prisma.user.findUniqueOrThrow({ where: { id: outcome.userId } });
    await sendEmail({ to: user.email, ...emailTemplates.challengeActivated(outcome.planName) });
  }
  return outcome;
}

export async function listMyPurchases(userId: string) {
  return prisma.purchase.findMany({
    where: { userId },
    // Plan name / size and the account the purchase created (Purchase History page)
    include: { plan: { select: { name: true, accountSize: true } }, tradingAccount: { select: { id: true } } },
    orderBy: { createdAt: 'desc' },
  });
}
