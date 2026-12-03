-- AlterEnum
ALTER TYPE "AccountStatus" ADD VALUE IF NOT EXISTS 'PASS_CANDIDATE';
ALTER TYPE "AccountStatus" ADD VALUE IF NOT EXISTS 'CLOSURE_PENDING';
ALTER TYPE "OrderType" ADD VALUE IF NOT EXISTS 'STOP_LIMIT';
ALTER TYPE "RiskEventType" ADD VALUE IF NOT EXISTS 'FORCED_CLOSE';
ALTER TYPE "RiskEventType" ADD VALUE IF NOT EXISTS 'BACKSTOP_PENDING';
ALTER TYPE "RiskEventType" ADD VALUE IF NOT EXISTS 'BACKSTOP_SETTLED';
ALTER TYPE "RiskEventType" ADD VALUE IF NOT EXISTS 'PROTECTIVE_EXIT_PENDING';
ALTER TYPE "RiskEventType" ADD VALUE IF NOT EXISTS 'PASS_CANDIDATE';
ALTER TYPE "RiskEventType" ADD VALUE IF NOT EXISTS 'FUNDING_BREACH';

-- AlterTable TradingAccount
ALTER TABLE "TradingAccount" ADD COLUMN "ruleSnapshot" JSONB,
ADD COLUMN "eventSeq" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN "version" INTEGER NOT NULL DEFAULT 1;

-- AlterTable Order
ALTER TABLE "Order" ADD COLUMN "exitExecution" TEXT,
ADD COLUMN "parentOrderId" UUID,
ADD COLUMN "ocoGroupId" UUID,
ADD COLUMN "bracket" JSONB,
ADD COLUMN "lifecycle" TEXT,
ADD COLUMN "pendingReason" TEXT,
ADD COLUMN "acceptedMarketable" BOOLEAN,
ADD COLUMN "quoteSnapshotId" UUID,
ADD COLUMN "triggerSeq" INTEGER,
ADD COLUMN "triggeredMark" DECIMAL(28,10),
ADD COLUMN "retryCount" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN "lastAttemptAt" TIMESTAMP(3),
ADD COLUMN "nextAttemptAt" TIMESTAMP(3),
ADD COLUMN "pendingAlertedAt" TIMESTAMP(3),
ADD COLUMN "version" INTEGER NOT NULL DEFAULT 1;
CREATE INDEX "Order_ocoGroupId_idx" ON "Order"("ocoGroupId");
CREATE INDEX "Order_parentOrderId_idx" ON "Order"("parentOrderId");

-- AlterTable Fill
ALTER TABLE "Fill" ADD COLUMN "attemptId" TEXT,
ADD COLUMN "snapshotId" UUID,
ADD COLUMN "classification" TEXT,
ADD COLUMN "eventDigest" TEXT;
CREATE UNIQUE INDEX "Fill_attemptId_key" ON "Fill"("attemptId");

-- AlterTable Position / FundingPayment
ALTER TABLE "Position" ADD COLUMN "epoch" INTEGER NOT NULL DEFAULT 1;
ALTER TABLE "FundingPayment" ADD COLUMN "epoch" INTEGER NOT NULL DEFAULT 1;

-- AlterTable Payout
ALTER TABLE "Payout" ADD COLUMN "grossAmount" DECIMAL(20,8),
ADD COLUMN "traderShare" DECIMAL(20,8),
ADD COLUMN "firmShare" DECIMAL(20,8),
ADD COLUMN "splitPct" DECIMAL(10,4),
ADD COLUMN "reservedAt" TIMESTAMP(3),
ADD COLUMN "restoredAt" TIMESTAMP(3),
ADD COLUMN "chainId" INTEGER,
ADD COLUMN "tokenAddress" TEXT,
ADD COLUMN "confirmations" INTEGER,
ADD COLUMN "verifiedAt" TIMESTAMP(3);

-- Existing accounts: freeze the rules they run with today into an immutable snapshot
UPDATE "TradingAccount" a SET "ruleSnapshot" = jsonb_build_object(
  'ruleVersion', p."ruleVersion",
  'planId', p."id",
  'planName', p."name",
  'startingBalance', a."startingBalance"::text,
  'stage', a."stage"::text,
  'profitTargetPct', p."profitTargetPct"::text,
  'dailyLossPct', p."dailyLossPct"::text,
  'maxDrawdownPct', p."maxDrawdownPct"::text,
  'maxLeverage', p."maxLeverage",
  'grossExposureMultiple', p."grossExposureMultiple",
  'dailyLossMethod', p."dailyLossMethod"::text,
  'drawdownType', p."drawdownType"::text
) FROM "Plan" p WHERE p."id" = a."planId" AND a."ruleSnapshot" IS NULL;

-- CreateTable AccountEvent
CREATE TABLE "AccountEvent" (
    "id" UUID NOT NULL,
    "accountId" UUID NOT NULL,
    "seq" INTEGER NOT NULL,
    "type" TEXT NOT NULL,
    "payload" JSONB NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "AccountEvent_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "AccountEvent_accountId_seq_key" ON "AccountEvent"("accountId", "seq");
CREATE INDEX "AccountEvent_accountId_createdAt_idx" ON "AccountEvent"("accountId", "createdAt");

-- CreateTable AccountHold
CREATE TABLE "AccountHold" (
    "id" UUID NOT NULL,
    "accountId" UUID NOT NULL,
    "amount" DECIMAL(20,8) NOT NULL,
    "kind" TEXT NOT NULL,
    "refType" TEXT,
    "refId" TEXT,
    "uniqueKey" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'ACTIVE',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "releasedAt" TIMESTAMP(3),
    CONSTRAINT "AccountHold_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "AccountHold_uniqueKey_key" ON "AccountHold"("uniqueKey");
CREATE INDEX "AccountHold_accountId_status_idx" ON "AccountHold"("accountId", "status");

-- CreateTable MarketSnapshot
CREATE TABLE "MarketSnapshot" (
    "id" UUID NOT NULL,
    "symbol" TEXT NOT NULL,
    "source" TEXT NOT NULL DEFAULT 'hyperliquid',
    "seq" INTEGER NOT NULL,
    "observedAt" TIMESTAMP(3),
    "receivedAt" TIMESTAMP(3) NOT NULL,
    "mark" DECIMAL(28,10),
    "oracle" DECIMAL(28,10),
    "bestBid" DECIMAL(28,10),
    "bestAsk" DECIMAL(28,10),
    "bids" JSONB NOT NULL,
    "asks" JSONB NOT NULL,
    "health" TEXT NOT NULL DEFAULT 'OK',
    "checksum" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "MarketSnapshot_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "MarketSnapshot_checksum_key" ON "MarketSnapshot"("checksum");
CREATE INDEX "MarketSnapshot_symbol_receivedAt_idx" ON "MarketSnapshot"("symbol", "receivedAt");

-- CreateTable ForcedCloseBatch
CREATE TABLE "ForcedCloseBatch" (
    "id" UUID NOT NULL,
    "accountId" UUID NOT NULL,
    "kind" TEXT NOT NULL,
    "riskEventId" UUID,
    "state" TEXT NOT NULL DEFAULT 'IN_PROGRESS',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "legs" JSONB NOT NULL,
    "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastAttemptAt" TIMESTAMP(3),
    "pendingSince" TIMESTAMP(3),
    "completedAt" TIMESTAMP(3),
    "uniqueKey" TEXT NOT NULL,
    CONSTRAINT "ForcedCloseBatch_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "ForcedCloseBatch_uniqueKey_key" ON "ForcedCloseBatch"("uniqueKey");
CREATE INDEX "ForcedCloseBatch_state_startedAt_idx" ON "ForcedCloseBatch"("state", "startedAt");
CREATE INDEX "ForcedCloseBatch_accountId_idx" ON "ForcedCloseBatch"("accountId");

-- CreateTable BackstopEvidence
CREATE TABLE "BackstopEvidence" (
    "id" UUID NOT NULL,
    "batchId" UUID NOT NULL,
    "marketId" UUID NOT NULL,
    "side" "PositionSide" NOT NULL,
    "residualQty" DECIMAL(28,10) NOT NULL,
    "referencePrice" DECIMAL(28,10),
    "source" TEXT,
    "result" TEXT NOT NULL,
    "evidence" JSONB NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "BackstopEvidence_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "BackstopEvidence_batchId_idx" ON "BackstopEvidence"("batchId");

-- AddForeignKey
ALTER TABLE "AccountEvent" ADD CONSTRAINT "AccountEvent_accountId_fkey" FOREIGN KEY ("accountId") REFERENCES "TradingAccount"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "AccountHold" ADD CONSTRAINT "AccountHold_accountId_fkey" FOREIGN KEY ("accountId") REFERENCES "TradingAccount"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "ForcedCloseBatch" ADD CONSTRAINT "ForcedCloseBatch_accountId_fkey" FOREIGN KEY ("accountId") REFERENCES "TradingAccount"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "BackstopEvidence" ADD CONSTRAINT "BackstopEvidence_batchId_fkey" FOREIGN KEY ("batchId") REFERENCES "ForcedCloseBatch"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- One-way mode only (Trading V5.2 TE-11): accounts without open positions are moved to ONE_WAY.
-- Accounts that still hold both legs of a market stay on HEDGE until the legs are reduced (the engine only allows reducing them).
UPDATE "TradingAccount" SET "positionMode" = 'ONE_WAY'
WHERE "positionMode" = 'HEDGE'
  AND NOT EXISTS (SELECT 1 FROM "Position" p WHERE p."accountId" = "TradingAccount"."id" AND p."size" > 0);
