import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { prisma } from '../../src/config/prisma';
import { getLeaderboard, getOverview, getEarnings, listCommissions, listReferrals, getCommissionSummary } from '../../src/modules/affiliates/affiliates.dashboard';
import * as admin from '../../src/modules/affiliates/affiliates.admin';
import * as payouts from '../../src/modules/affiliates/affiliates.payouts';
import * as perks from '../../src/modules/affiliates/affiliates.perks';
import { createCommissionForPurchase, releaseDueCommissions, rejectCommission } from '../../src/modules/affiliates/affiliates.service';
import { validateAffiliateSettings } from '../../src/modules/affiliates/affiliates.rules';
import { saveSetting } from '../../src/modules/settings/settings.service';
import { errorCode, wipeDatabase } from './helpers';

// Affiliate program against a real database: commission rules, admin overrides, hold + release, withdrawal, payout decisions.
const run = process.env.RUN_DB_TESTS ? describe : describe.skip;
const WALLET = `0x${'ab'.repeat(20)}`;
const HASH = `0x${'cd'.repeat(32)}`;
const rnd = () => randomBytes(5).toString('hex');

async function newUser(opts: { affiliate?: boolean; referredById?: string } = {}) {
  return prisma.user.create({
    data: { email: `u-${rnd()}@test.local`, referralCode: rnd().toUpperCase(), portals: opts.affiliate ? ['AFFILIATE'] : ['TRADER'], referredById: opts.referredById },
  });
}

let planId = '';
// A paid purchase of `amount` by `userId`, with the commission created the same way payments.service does it
async function pay(userId: string, amount = 100) {
  const purchase = await prisma.purchase.create({ data: { userId, planId, amount, status: 'PAID', paidAt: new Date() } });
  await prisma.$transaction((tx) => createCommissionForPurchase(tx, purchase.id));
  return purchase;
}
// Moves the hold period of every pending commission into the past
const endHold = () => prisma.commission.updateMany({ where: { status: 'PENDING', holdUntil: { not: null } }, data: { holdUntil: new Date(Date.now() - 1000) } });

run('affiliate program', () => {
  beforeAll(async () => {
    await wipeDatabase();
  });
  beforeEach(async () => {
    await wipeDatabase();
    const plan = await prisma.plan.create({ data: { name: 'Aff', accountSize: 10000, price: 100, profitTargetPct: 10, dailyLossPct: 5, maxDrawdownPct: 10 } });
    planId = plan.id;
  });
  afterAll(async () => {
    await wipeDatabase();
  });

  it('first purchase earns the level commission, renewals earn the recurring rate, then the hold period applies', async () => {
    const aff = await newUser({ affiliate: true });
    const buyer = await newUser({ referredById: aff.id });
    await pay(buyer.id, 100);
    await pay(buyer.id, 200);
    const rows = await prisma.commission.findMany({ where: { affiliateUserId: aff.id }, orderBy: { createdAt: 'asc' } });
    expect(rows.map((r) => [r.kind, r.amount.toString(), r.status])).toEqual([['INITIAL', '15', 'PENDING'], ['RECURRING', '20', 'PENDING']]);
    expect(rows[0].holdUntil!.getTime()).toBeGreaterThan(Date.now() + 13 * 86_400_000);
    expect(await prisma.affiliateNotification.count({ where: { userId: aff.id, type: 'commissions' } })).toBe(2);
    // Nothing is withdrawable during the hold
    expect(await releaseDueCommissions(prisma, aff.id)).toBe(0);
    await endHold();
    expect(await releaseDueCommissions(prisma, aff.id)).toBe(2);
  });

  it('no commission for self referral, free purchases, non-affiliates or suspended affiliates', async () => {
    const aff = await newUser({ affiliate: true });
    const selfBuyer = await prisma.user.update({ where: { id: aff.id }, data: { referredById: aff.id } });
    await pay(selfBuyer.id);
    const trader = await newUser();
    const buyer = await newUser({ referredById: trader.id });
    await pay(buyer.id);
    const buyer2 = await newUser({ referredById: aff.id });
    await pay(buyer2.id, 0);
    await admin.updateAffiliate(aff.id, { status: 'suspended', reason: 'checking' }, aff.id);
    await pay(buyer2.id, 100);
    expect(await prisma.commission.count()).toBe(0);
  });

  it('admin can set any percentage and pass a level', async () => {
    const aff = await newUser({ affiliate: true });
    const b1 = await newUser({ referredById: aff.id });
    const updated = await admin.updateAffiliate(aff.id, { commission: 33.5, recurring: 12, level: 'APEX' }, aff.id);
    expect(updated).toMatchObject({ level: 'APEX', levelOverride: 'APEX', commission: 33.5, recurring: 12, commissionOverride: 33.5 });
    await pay(b1.id, 100);
    await pay(b1.id, 100);
    const rows = await prisma.commission.findMany({ where: { affiliateUserId: aff.id }, orderBy: { createdAt: 'asc' } });
    expect(rows.map((r) => r.amount.toString())).toEqual(['33.5', '12']);
    expect(rows[0].level).toBe('APEX');
    // Level pass created certificates for all three levels
    expect(await prisma.affiliateLevelAchievement.count({ where: { userId: aff.id } })).toBe(3);
    // Clearing the overrides returns to the standard rates; a value equal to the standard is not stored as an override
    const back = await admin.updateAffiliate(aff.id, { commission: null, recurring: 10, level: null }, aff.id);
    expect(back).toMatchObject({ level: 'AXIS', commission: 15, commissionOverride: null, recurring: 10, recurringOverride: null });
    // Optimistic locking
    expect(await errorCode(admin.updateAffiliate(aff.id, { name: 'x', ifVersion: 1 }, aff.id))).toBe('CONFLICT');
  });

  it('a flagged commission waits for an admin', async () => {
    const aff = await newUser({ affiliate: true });
    const buyer = await newUser({ referredById: aff.id });
    await prisma.refreshToken.createMany({
      data: [aff.id, buyer.id].map((userId) => ({ userId, tokenHash: rnd(), expiresAt: new Date(Date.now() + 1e9), ip: '203.0.113.9' })),
    });
    await pay(buyer.id);
    const c = await prisma.commission.findFirstOrThrow();
    expect(c.flag).toBe('same-ip-signups');
    await endHold();
    expect(await releaseDueCommissions(prisma)).toBe(0);
    await admin.updateCommissionAdmin(c.id, { clearFlag: true }, aff.id);
    expect(await releaseDueCommissions(prisma)).toBe(1);
  });

  it('withdrawal: wallet, minimum, cooldown, request, approve, paid', async () => {
    const aff = await newUser({ affiliate: true });
    const buyer = await newUser({ referredById: aff.id });
    await pay(buyer.id, 400); // 60
    await endHold();
    expect(await errorCode(payouts.requestWithdrawal(aff.id))).toBe('NO_WALLET');
    expect((await payouts.saveWallet(aff.id, WALLET)).blockedReason).toBe('WALLET_COOLDOWN');
    expect(await errorCode(payouts.saveWallet(aff.id, '0x123'))).toBe('INVALID_WALLET');
    expect(await errorCode(payouts.requestWithdrawal(aff.id))).toBe('WALLET_COOLDOWN');
    await prisma.affiliateProfile.update({ where: { userId: aff.id }, data: { walletUpdatedAt: new Date(Date.now() - 48 * 3_600_000) } });
    const summary = await payouts.getPayoutSummary(aff.id);
    expect(summary).toMatchObject({ available: '60.00', minimum: '50.00', canWithdraw: true });

    const { payout } = await payouts.requestWithdrawal(aff.id);
    expect(payout).toMatchObject({ amount: '60.00', status: 'Pending', rawStatus: 'PENDING' });
    expect((await payouts.getPayoutSummary(aff.id))).toMatchObject({ available: '0.00', pendingApproval: '60.00' });
    expect(await errorCode(payouts.requestWithdrawal(aff.id))).toBe('BELOW_MINIMUM');

    await payouts.approveAffiliatePayout(payout.id, aff.id);
    expect(await errorCode(payouts.markAffiliatePayoutPaid(payout.id, aff.id, '0x12'))).toBe('INVALID_TX_HASH');
    await payouts.markAffiliatePayoutPaid(payout.id, aff.id, HASH);
    expect(await payouts.getPayoutSummary(aff.id)).toMatchObject({ paidToDate: '60.00', pendingApproval: '0.00', available: '0.00' });
    expect((await prisma.commission.findFirstOrThrow()).status).toBe('PAID');
    const history = await payouts.listMyPayouts(aff.id, { status: 'paid', page: 1, pageSize: 10 });
    expect(history.items[0]).toMatchObject({ status: 'Paid', method: 'USDC · BSC', txHash: HASH });
    expect(history.items[0].explorerUrl).toContain(HASH);
    expect(await errorCode(payouts.rejectAffiliatePayout(payout.id, aff.id, 'late'))).toBe('CONFLICT');
  });

  it('a rejected payout gives the money back; a payout inside its hold cannot be approved', async () => {
    const aff = await newUser({ affiliate: true });
    const buyer = await newUser({ referredById: aff.id });
    await pay(buyer.id, 400);
    await endHold();
    await prisma.affiliateProfile.upsert({
      where: { userId: aff.id },
      create: { userId: aff.id, payoutWallet: WALLET, walletUpdatedAt: new Date(Date.now() - 48 * 3_600_000) },
      update: { payoutWallet: WALLET, walletUpdatedAt: new Date(Date.now() - 48 * 3_600_000) },
    });
    const { payout } = await payouts.requestWithdrawal(aff.id);
    await prisma.affiliatePayout.update({ where: { id: payout.id }, data: { holdUntil: new Date(Date.now() + 86_400_000) } });
    expect(await errorCode(payouts.approveAffiliatePayout(payout.id, aff.id))).toBe('IN_HOLD_PERIOD');
    await payouts.rejectAffiliatePayout(payout.id, aff.id, 'wallet mismatch');
    expect(await payouts.getPayoutSummary(aff.id)).toMatchObject({ available: '60.00', pendingApproval: '0.00' });
    // The affiliate can ask again
    expect((await payouts.requestWithdrawal(aff.id)).payout.rawStatus).toBe('PENDING');
  });

  it('commissions can be reversed until they are in a withdrawal', async () => {
    const aff = await newUser({ affiliate: true });
    const buyer = await newUser({ referredById: aff.id });
    await pay(buyer.id);
    const c = await prisma.commission.findFirstOrThrow();
    await rejectCommission(prisma, c.id, 'refund', aff.id);
    expect((await prisma.commission.findUniqueOrThrow({ where: { id: c.id } })).status).toBe('REJECTED');
    expect(await errorCode(admin.updateCommissionAdmin(c.id, { status: 'PAID' }, aff.id))).toBe('CONFLICT');
  });

  it('dashboard read models, leaderboard, codes, giveaways, certificates and admin lists', async () => {
    const aff = await newUser({ affiliate: true });
    const other = await newUser({ affiliate: true });
    const b1 = await newUser({ referredById: aff.id });
    const b2 = await newUser({ referredById: aff.id });
    const b3 = await newUser({ referredById: other.id });
    await pay(b1.id, 100);
    await pay(b1.id, 100);
    await pay(b3.id, 100);
    await endHold();

    await perks.trackClick(aff.referralCode, '203.0.113.1', 'ua');
    await perks.trackClick(aff.referralCode, '203.0.113.1', 'ua'); // same visitor, same day
    await perks.trackClick(aff.referralCode, '203.0.113.2', 'ua');
    expect(await perks.trackClick('NOPE1234', '1.1.1.1', 'ua')).toEqual({ ok: true, valid: false });

    const o = await getOverview(aff.id);
    expect(o.stats).toMatchObject({ totalReferrals: 2, totalCommissions: '25.00', pendingPayout: '25.00', clicks: 2, signups: 2, conversionRate: 100 });
    expect(o.levelProgress).toMatchObject({ level: 'AXIS', nextLevel: 'ONYX', nextLevelAt: 51 });
    expect(o.recentReferrals).toHaveLength(2);

    const refs = await listReferrals(aff.id, { status: 'active', page: 1, pageSize: 10 });
    expect(refs.total).toBe(1);
    expect(refs.items[0]).toMatchObject({ status: 'Active', commission: '25.00' });
    expect(refs.counts).toEqual({ all: 2, active: 1, pending: 1 });
    void b2;

    const earnings = await getEarnings(aff.id, '7d');
    expect(earnings.series).toHaveLength(7);
    expect(earnings.series.at(-1)).toMatchObject({ earnings: '25.00', recurring: '10.00', signups: 2 });
    expect(earnings.summary.bestDay?.amount).toBe('25.00');

    const summary = await getCommissionSummary(aff.id);
    expect(summary.levels.map((l) => l.range)).toEqual(['0–50', '51–250', '251+']);
    expect((await listCommissions(aff.id, { kind: 'recurring', page: 1, pageSize: 10 })).total).toBe(1);

    // Leaderboard: aff 25 first, other 15 second. A private profile shows as Anonymous to others
    await prisma.user.update({ where: { id: other.id }, data: { leaderboardPublic: false, username: 'hidden' } });
    await prisma.user.update({ where: { id: aff.id }, data: { username: 'shown' } });
    const lb = await getLeaderboard(aff.id, { period: '30d', page: 1, pageSize: 6 });
    expect(lb.podium.map((p) => [p.name, p.earning])).toEqual([['shown', '25.00'], ['Anonymous', '15.00']]);
    expect(lb.you).toMatchObject({ rank: 1, earning: '25.00' });

    // Referral code
    expect(await perks.checkReferralCode(aff.id, 'hafiz')).toMatchObject({ code: 'HAFIZ', available: true });
    expect((await perks.changeReferralCode(aff.id, 'hafiz')).link).toBe('http://localhost:3000/ref/HAFIZ');
    expect(await errorCode(perks.changeReferralCode(other.id, 'Hafiz'))).toBe('CONFLICT');

    // Giveaways + certificates (AXIS only)
    const g = await perks.listGiveaways(aff.id);
    expect(g.tiers.map((t) => t.unlocked)).toEqual([true, false, false]);
    expect(await errorCode(perks.requestGiveaway(aff.id, 'onyx'))).toBe('FORBIDDEN');
    const req = await perks.requestGiveaway(aff.id, 'axis', 'please');
    expect(await errorCode(perks.requestGiveaway(aff.id, 'axis'))).toBe('CONFLICT');
    expect((await admin.decideGiveawayRequest(req.id, 'APPROVED', aff.id)).status).toBe('approved');
    const certs = await perks.listCertificates(aff.id);
    expect(certs.items.map((c) => c.unlocked)).toEqual([true, false, false]);
    expect(await errorCode(perks.getCertificate(aff.id, 'APEX'))).toBe('FORBIDDEN');
    expect((await perks.getCertificate(aff.id, 'axis')).certificateId).toMatch(/^PERPEYE-AXIS-/);

    // Notifications
    const n = await perks.listNotifications(aff.id);
    expect(n.unread).toBeGreaterThan(0);
    await perks.markAllNotificationsRead(aff.id);
    expect((await perks.listNotifications(aff.id)).unread).toBe(0);

    // Admin lists
    const list = await admin.listAffiliates({ page: 1, pageSize: 10 });
    expect(list.total).toBe(2);
    expect(list.items.find((i) => i.id === aff.id)).toMatchObject({ referrals: 2, earnings: 25, status: 'active' });
    expect((await admin.listReferralsAdmin({ affiliateId: aff.id, page: 1, pageSize: 10 })).items.map((r) => r.status).sort()).toEqual(['purchased', 'signed up']);
    expect((await admin.listCommissionsAdmin({ affiliateId: aff.id, page: 1, pageSize: 10 })).total).toBe(2);
  });

  it('admin can add an affiliate by e-mail and the platform settings are validated', async () => {
    const staff = await newUser();
    const created = await admin.createAffiliate({ name: 'Hafiz', email: 'Hafiz@Test.Local', code: 'hafiz1', commission: 18, holdDays: 7 }, staff.id);
    expect(created).toMatchObject({ name: 'Hafiz', email: 'hafiz@test.local', code: 'HAFIZ1', commission: 18, holdDays: 7, status: 'active' });
    expect(await errorCode(admin.createAffiliate({ name: 'X', email: 'x@test.local', code: 'HAFIZ1' }, staff.id))).toBe('CONFLICT');
    // 15 equals the AXIS rate, so it is stored as "no override"
    expect((await admin.createAffiliate({ name: 'Y', email: 'y@test.local', code: 'YYY', commission: 15 }, staff.id)).commissionOverride).toBeNull();

    await saveSetting('affiliate', validateAffiliateSettings({}, { holdDays: 3, levels: [
      { level: 'AXIS', minReferrals: 0, commissionPct: '12', recurringPct: '5' },
      { level: 'ONYX', minReferrals: 10, commissionPct: '14', recurringPct: '5' },
      { level: 'APEX', minReferrals: 20, commissionPct: '16', recurringPct: '5' },
    ] }));
    const aff = await newUser({ affiliate: true });
    const buyer = await newUser({ referredById: aff.id });
    await pay(buyer.id, 100);
    const c = await prisma.commission.findFirstOrThrow();
    expect(c.amount.toString()).toBe('12');
    expect(c.holdUntil!.getTime()).toBeLessThan(Date.now() + 4 * 86_400_000);
  });
});