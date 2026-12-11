import { readFileSync } from 'node:fs';
import Fastify from 'fastify';
import { parse as parseYaml } from 'yaml';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { errorHandler } from '../src/middleware/error-handler';
import { paymentRoutes } from '../src/modules/payments/payments.routes';

// CHK-08 contract test: the real payment routes (in memory, no database needed for these two) against docs/openapi-rbac.yaml.
type Schema = { required?: string[]; properties?: Record<string, unknown> };
const doc = parseYaml(readFileSync('docs/openapi-rbac.yaml', 'utf8'));
const schema = (name: string): Schema => doc.components.schemas[name];
const keys = (o: object) => Object.keys(o).sort();

const app = Fastify();
beforeAll(async () => {
  app.setErrorHandler(errorHandler);
  await app.register(paymentRoutes, { prefix: '/api/v1/payments' });
  await app.ready();
});
afterAll(() => app.close());

describe('checkout API contract (OpenAPI)', () => {
  it('documents the checkout paths', () => {
    for (const p of ['/api/v1/payments/products', '/api/v1/payments/quote', '/api/v1/payments/checkout']) expect(doc.paths[p], p).toBeTruthy();
  });

  it('GET /products matches CheckoutProducts', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/v1/payments/products' });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    const s = schema('CheckoutProducts');
    expect(keys(body)).toEqual([...(s.required ?? [])].sort());
    const item = (s.properties!.products as { items: Schema }).items;
    for (const p of body.products) expect(keys(p)).toEqual([...(item.required ?? [])].sort());
  });

  it('POST /quote matches CheckoutQuote and ProductSnapshot exactly', async () => {
    const res = await app.inject({ method: 'POST', url: '/api/v1/payments/quote', payload: { product: 'BREEZE', amount: 100 } });
    expect(res.statusCode).toBe(200);
    const q = res.json();
    expect(keys(q)).toEqual([...(schema('CheckoutQuote').required ?? [])].sort());
    expect(keys(q.snapshot)).toEqual([...(schema('ProductSnapshot').required ?? [])].sort());
    expect(q.fundingAmount).toBe(7500);
    expect(q.limits).toEqual({ minFee: 25, maxFee: 1500, feeStep: 1, maxAccountSize: 200_000 });
  });

  it('documented 422 codes are the ones returned', async () => {
    const codes = async (payload: object) => (await app.inject({ method: 'POST', url: '/api/v1/payments/quote', payload })).json().code;
    const documented = doc.paths['/api/v1/payments/quote'].post.responses['422'].description as string;
    for (const c of [
      await codes({ product: 'ELITE', amount: 24 }),
      await codes({ product: 'CUSTOM', amount: 1500, custom: { profitTargetPct: 12, dailyLossPct: 2, maxDrawdownPct: 3, profitSplitPct: 80 } }),
      await codes({ product: 'CUSTOM', amount: 100, custom: { profitTargetPct: 9 } }),
    ]) {
      expect(documented).toContain(c);
    }
  });
});
