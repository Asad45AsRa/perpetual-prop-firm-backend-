-- B09: durable record of every captured funding boundary (missed hours are replayed after an outage)
CREATE TABLE "FundingBoundary" (
    "hourStart" TIMESTAMP(3) NOT NULL,
    "capturedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "mode" TEXT NOT NULL DEFAULT 'LIVE',
    "positions" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "FundingBoundary_pkey" PRIMARY KEY ("hourStart")
);

-- B25 / B29: one funded account per evaluation account, enforced by the database.
-- If this statement fails, duplicate funded accounts already exist: review them first
--   SELECT "sourceAccountId", COUNT(*) FROM "TradingAccount" WHERE "sourceAccountId" IS NOT NULL GROUP BY 1 HAVING COUNT(*) > 1;
-- (PostgreSQL allows many NULL values in a unique index, accounts without a source are not affected.)
CREATE UNIQUE INDEX "TradingAccount_sourceAccountId_key" ON "TradingAccount"("sourceAccountId");