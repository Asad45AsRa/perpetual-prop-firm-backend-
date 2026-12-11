import type { FastifyInstance } from 'fastify';
import { prisma } from '../../config/prisma';
import { toD } from '../../utils/decimal';
import { INSTANT_FUNDED_CAP } from '../payments/checkout-products';
import { getSetting } from '../settings/settings.service';

// =====================================================================
// Public platform figures for the marketing site (home page hero, Explore section).
// Everything is computed from the database, except the payout reserve (a treasury figure set by an admin in
// Platform settings -> site.payoutReserveUsd). Cached for a minute: these are aggregate queries.
// =====================================================================

const PAID = ['SENT', 'CONFIRMED'] as const;
const CACHE_MS = 60_000;
let cache: { at: number; body: unknown } | null = null;

/** "0x0b6a1234...861f" -> "0x0b6a..861f" (enough to recognise a wallet, not to copy it). */
const maskWallet = (w: string) => (w.length > 12 ? `${w.slice(0, 6)}..${w.slice(-4)}` : w.replace(/.(?=.{4})/g, '•'));

async function compute() {
  const [paid, avg, funded, volume, activeTraders, recent, payoutSettings, site] = await Promise.all([
    prisma.payout.aggregate({ where: { status: { in: [...PAID] } }, _sum: { amount: true }, _count: { _all: true } }),
    // Request -> on-chain verification (or last update) of the paid payouts
    prisma.$queryRaw<{ seconds: number | null }[]>`
      SELECT AVG(EXTRACT(EPOCH FROM (COALESCE("verifiedAt", "updatedAt") - "createdAt")))::float AS seconds
      FROM "Payout" WHERE status IN ('SENT', 'CONFIRMED')`,
    prisma.tradingAccount.aggregate({ where: { stage: 'FUNDED', status: 'ACTIVE' }, _sum: { startingBalance: true } }),
    prisma.$queryRaw<{ usd: string | null }[]>`SELECT SUM(price * size)::text AS usd FROM "Fill"`,
    prisma.tradingAccount.findMany({ where: { status: 'ACTIVE' }, distinct: ['userId'], select: { userId: true } }),
    prisma.payout.findMany({ where: { status: { in: [...PAID] } }, orderBy: { createdAt: 'desc' }, take: 6, select: { walletAddress: true, amount: true, createdAt: true } }),
    getSetting('payout'),
    getSetting('site'),
  ]);

  return {
    asOf: new Date().toISOString(),
    payoutReserveUsd: toD(site.payoutReserveUsd).toNumber(),
    lifetimePayoutsUsd: toD(paid._sum.amount ?? 0).toNumber(),
    payoutsCount: paid._count._all,
    // null until the first payout is paid
    avgPayoutSeconds: avg[0]?.seconds ?? null,
    fundedAumUsd: toD(funded._sum.startingBalance ?? 0).toNumber(),
    tradedVolumeUsd: toD(volume[0]?.usd ?? 0).toNumber(),
    activeTraders: activeTraders.length,
    recentPayouts: recent.map((p) => ({ wallet: maskWallet(p.walletAddress), amountUsd: toD(p.amount).toNumber(), at: p.createdAt.toISOString() })),
    // Programme facts shown next to the figures
    maxTotalFundingUsd: INSTANT_FUNDED_CAP,
    profitSplitPct: toD(payoutSettings.profitSplitPct).toNumber(),
    payoutCooldownHours: payoutSettings.cooldownHours,
  };
}

export async function statsRoutes(app: FastifyInstance) {
  app.get('/', async () => {
    if (!cache || Date.now() - cache.at > CACHE_MS) cache = { at: Date.now(), body: await compute() };
    return cache.body;
  });
}
