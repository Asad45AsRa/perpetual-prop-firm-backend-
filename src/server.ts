import { buildApp } from './app';
import { env, fixedLoginCode } from './config/env';
import { logger } from './config/logger';
import { prisma } from './config/prisma';
import { runStartupRecovery, startJobs, stopJobs } from './jobs';
import { getTrackedMarkets, syncMarkets } from './modules/markets/market.service';
import { priceFeed } from './modules/markets/price-feed';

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
  // B32: recovery (missed funding hours, midnight reset, open forced closes) finishes BEFORE the server accepts requests
  if (env.ENABLE_JOBS) {
    try {
      await runStartupRecovery();
    } catch (err) {
      logger.error({ err }, 'Startup recovery failed, continuing (the background jobs retry every step)');
    }
  }
  await app.listen({ port: env.PORT, host: env.HOST });
  // B34: the code itself is never written to the log, only the fact that the testing shortcut is on
  if (fixedLoginCode) logger.warn('FIXED_LOGIN_CODE is ON: sign-in codes are NOT random (testing only, never in production)');

  if (env.ENABLE_JOBS) startJobs();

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