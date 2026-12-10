import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../../src/app';
import { prisma } from '../../src/config/prisma';
import { signAccessToken } from '../../src/utils/tokens';
import { wipeDatabase } from './helpers';

const run = process.env.RUN_DB_TESTS ? describe : describe.skip;
const rnd = () => randomBytes(5).toString('hex');

run('affiliate HTTP routes', () => {
  let app: Awaited<ReturnType<typeof buildApp>>;
  let affCookie = '';
  let adminCookie = '';
  let affId = '';
  let buyerId = '';
  beforeAll(async () => {
    await wipeDatabase();
    app = await buildApp();
    const aff = await prisma.user.create({ data: { email: `a-${rnd()}@t.local`, referralCode: rnd().toUpperCase(), portals: ['AFFILIATE'] } });
    const buyer = await prisma.user.create({ data: { email: `b-${rnd()}@t.local`, referralCode: rnd().toUpperCase(), referredById: aff.id } });
    const admin = await prisma.user.create({ data: { email: `s-${rnd()}@t.local`, referralCode: rnd().toUpperCase(), role: 'SUPER_ADMIN', portals: [] } });
    affId = aff.id;
    buyerId = buyer.id;
    affCookie = `pp_at=${signAccessToken({ sub: aff.id, role: 'USER', mfa: false })}`;
    adminCookie = `pp_admin_at=${signAccessToken({ sub: admin.id, role: 'SUPER_ADMIN', mfa: true })}`;
  });
  afterAll(async () => {
    await app.close();
    await wipeDatabase();
  });

  const call = (method: 'GET' | 'POST' | 'PATCH' | 'PUT', url: string, cookie?: string, payload?: unknown) =>
    app.inject({ method, url: `/api/v1${url}`, headers: cookie ? { cookie } : {}, payload: payload as object | undefined });

  it('guards: anonymous 401, a trader without the affiliate portal 403', async () => {
    expect((await call('GET', '/affiliates/overview')).statusCode).toBe(401);
    expect((await call('GET', '/admin/affiliates')).statusCode).toBe(401);
    const t = await prisma.user.create({ data: { email: `t-${rnd()}@t.local`, referralCode: rnd().toUpperCase(), portals: ['TRADER'] } });
    const res = await call('GET', '/affiliates/overview', `pp_at=${signAccessToken({ sub: t.id, role: 'USER', mfa: false })}`);
    expect(res.statusCode).toBe(403);
    // an affiliate cookie must not open the admin API
    expect((await call('GET', '/admin/affiliates', affCookie)).statusCode).toBe(401);
  });

  it('affiliate dashboard endpoints answer', async () => {
    for (const url of ['/affiliates/me', '/affiliates/overview', '/affiliates/earnings?range=7d', '/affiliates/leaderboard', '/affiliates/referrals?status=Pending', '/affiliates/referral-link',
      '/affiliates/referral-link/availability?code=abc', '/affiliates/commissions/summary', '/affiliates/commissions', '/affiliates/payouts/summary', '/affiliates/payouts?status=Paid',
      '/affiliates/giveaways', '/affiliates/certificates', '/affiliates/certificates/AXIS', '/affiliates/notifications']) {
      const res = await call('GET', url, affCookie);
      expect(res.statusCode, `${url} -> ${res.body}`).toBe(200);
    }
    expect((await call('GET', '/affiliates/earnings?range=2d', affCookie)).statusCode).toBe(400);
    expect((await call('GET', '/affiliates/certificates/APEX', affCookie)).statusCode).toBe(403);
    const pending = JSON.parse((await call('GET', '/affiliates/referrals?status=Pending', affCookie)).body);
    expect(pending.items.map((i: { id: string }) => i.id)).toEqual([buyerId]);
  });

  it('wallet, code and withdrawal validation over HTTP', async () => {
    expect((await call('PUT', '/affiliates/payouts/wallet', affCookie, { address: 'nope-nope-nope' })).statusCode).toBe(422);
    expect((await call('PUT', '/affiliates/payouts/wallet', affCookie, { address: `0x${'1'.repeat(40)}` })).statusCode).toBe(200);
    const w = await call('POST', '/affiliates/payouts/withdraw', affCookie, {});
    expect(w.statusCode).toBe(422);
    expect(JSON.parse(w.body).code).toBe('WALLET_COOLDOWN');
    expect((await call('PATCH', '/affiliates/referral-link', affCookie, { code: 'my-code' })).statusCode).toBe(200);
    expect((await call('PATCH', '/affiliates/referral-link', affCookie, { code: 'x' })).statusCode).toBe(409);
    expect((await call('POST', '/affiliates/giveaways/APEX/request', affCookie, {})).statusCode).toBe(403);
    expect((await call('POST', '/affiliates/giveaways/axis/request', affCookie, { note: 'hi' })).statusCode).toBe(201);
  });

  it('public click tracking', async () => {
    const code = (await prisma.user.findUniqueOrThrow({ where: { id: affId } })).referralCode;
    const res = await call('POST', '/affiliates/clicks', undefined, { code });
    expect(JSON.parse(res.body)).toEqual({ ok: true, valid: true });
    expect(JSON.parse((await call('POST', '/affiliates/clicks', undefined, { code: 'ZZZZZZ' })).body).valid).toBe(false);
  });

  it('admin: list, create, edit rates + level, suspend, settings validation', async () => {
    const list = JSON.parse((await call('GET', '/admin/affiliates?facet=status,fraudFlags', adminCookie)).body);
    expect(list.total).toBe(1);
    expect(list.facets.status).toEqual(['active', 'suspended']);

    const created = await call('POST', '/admin/affiliates', adminCookie, { name: 'New One', email: 'new@t.local', code: 'newone', commission: 18, holdDays: 5, status: 'active' });
    expect(created.statusCode, created.body).toBe(201);
    const id = JSON.parse(created.body).id;

    const edited = await call('PATCH', `/admin/affiliates/${id}`, adminCookie, { commission: 40, recurring: 22.5, level: 'ONYX', code: 'ignored', referrals: 99 });
    expect(JSON.parse(edited.body)).toMatchObject({ commission: 40, recurring: 22.5, level: 'ONYX', levelOverride: 'ONYX' });
    expect((await call('PATCH', `/admin/affiliates/${id}`, adminCookie, { commission: 140 })).statusCode).toBe(400);
    expect((await call('PATCH', `/admin/affiliates/${id}`, adminCookie, { level: 'GOLD' })).statusCode).toBe(400);

    expect((await call('POST', `/admin/affiliates/${id}/suspend`, adminCookie, { reason: 'fraud check' })).statusCode).toBe(200);
    expect(JSON.parse((await call('GET', `/admin/affiliates/${id}`, adminCookie)).body).status).toBe('suspended');
    expect((await call('GET', '/admin/affiliates?status=suspended', adminCookie)).body).toContain(id);
    expect((await call('POST', `/admin/affiliates/${id}/restore`, adminCookie, {})).statusCode).toBe(200);

    for (const url of [`/admin/referrals?affiliateId=${affId}`, '/admin/commissions', '/admin/affiliate-payouts', '/admin/affiliate-payouts/export', '/admin/affiliates/export', '/admin/giveaway-requests']) {
      expect((await call('GET', url, adminCookie)).statusCode, url).toBe(200);
    }
    const gr = JSON.parse((await call('GET', '/admin/giveaway-requests', adminCookie)).body);
    expect(gr.total).toBe(1);
    expect((await call('POST', `/admin/giveaway-requests/${gr.items[0].id}/approve`, adminCookie, {})).statusCode).toBe(200);

    const bad = await call('PUT', '/admin/settings/affiliate', adminCookie, { holdDays: -1 });
    expect(bad.statusCode).toBe(400);
    const ok = await call('PUT', '/admin/settings/affiliate', adminCookie, { holdDays: 10, minPayoutUsd: '25' });
    expect(ok.statusCode, ok.body).toBe(200);
    const settings = JSON.parse((await call('GET', '/admin/settings', adminCookie)).body);
    expect(settings.affiliate.holdDays).toBe(10);
    expect(settings.affiliate.levels).toHaveLength(3);
  });
});