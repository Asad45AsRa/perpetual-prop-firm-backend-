import { buildApp } from './app';
import { env, fixedLoginCode, freeCheckout } from './config/env';
import { logger } from './config/logger';
import { prisma } from './config/prisma';
import { runStartupRecovery, startJobs, stopJobs } from './jobs';
import { getTrackedMarkets, syncMarkets } from './modules/markets/market.service';
import { priceFeed } from './modules/markets/price-feed';
import { followDurableReadiness, setReadiness } from './modules/risk/readiness';

async function main() {
  await prisma.$connect();

  // Step 4: load market details and start live prices (BTC and ETH first)
  try {
    await syncMarkets();
  } catch (err) {
    logger.error({ err }, 'Market sync failed, continuing with markets already in the database');
  }
  priceFeed.start(await getTrackedMarkets());

  const app = await buildApp();
  // RK-03: the server starts as RECOVERING. Liveness, read-only routes and cancellation are available at once; exposure-increasing routes stay
  // gated until the recovery checks passed (runStartupRecovery below). An instance without jobs follows the durable readiness state.
  if (env.ENABLE_JOBS) await setReadiness('RECOVERING', 'STARTUP');
  else followDurableReadiness();
  await app.listen({ port: env.PORT, host: env.HOST });
  // B34: the code itself is never written to the log, only the fact that the testing shortcut is on
  if (fixedLoginCode) logger.warn('FIXED_LOGIN_CODE is ON: sign-in codes are NOT random (testing only, never in production)');
  if (freeCheckout) logger.warn('FREE_CHECKOUT is ON: checkout creates accounts WITHOUT payment (testing only, never in production)');

  if (env.ENABLE_JOBS) {
    startJobs();
    // Retries with backoff until every check passed; a failure never opens exposure-increasing routes (B32 / RK-03)
    void runStartupRecovery().catch((err) => logger.error({ err }, 'Startup recovery loop stopped unexpectedly, trading stays gated'));
  }

  // Graceful shutdown so in-flight requests and transactions can finish
  const shutdown = async (signal: string) => {
    logger.info({ signal }, 'Shutting down');
    stopJobs();
    priceFeed.stop();
    await app.close();
    await prisma.$disconnect();
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

main().catch((err) => {
  logger.fatal({ err }, 'Failed to start server');
  process.exit(1);
});
//s