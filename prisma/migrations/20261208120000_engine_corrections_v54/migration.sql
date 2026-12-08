-- CL-03: step-wise completion tracking per funding hour
ALTER TABLE "FundingBoundary"
  ADD COLUMN "captureComplete" BOOLEAN NOT NULL DEFAULT true,
  ADD COLUMN "unresolved" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "referenceComplete" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "settlementComplete" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "riskEvaluated" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "completedAt" TIMESTAMP(3),
  ADD COLUMN "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP;

-- CL-03: contiguous verified watermark
CREATE TABLE "FundingWatermark" (
    "id" TEXT NOT NULL,
    "settledThrough" TIMESTAMP(3) NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "FundingWatermark_pkey" PRIMARY KEY ("id")
);

-- CL-01: immutable position facts per hour boundary
CREATE TABLE "FundingBoundaryPosition" (
    "id" UUID NOT NULL,
    "hourStart" TIMESTAMP(3) NOT NULL,
    "accountId" UUID NOT NULL,
    "positionId" UUID NOT NULL,
    "marketId" UUID NOT NULL,
    "side" "PositionSide" NOT NULL,
    "size" DECIMAL(28,10) NOT NULL,
    "epoch" INTEGER NOT NULL,
    "source" TEXT NOT NULL DEFAULT 'LIVE',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "FundingBoundaryPosition_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "FundingBoundaryPosition_hourStart_positionId_key" ON "FundingBoundaryPosition"("hourStart", "positionId");
CREATE INDEX "FundingBoundaryPosition_hourStart_idx" ON "FundingBoundaryPosition"("hourStart");

-- CL-02: durable verified Oracle observations
CREATE TABLE "FundingOracleObservation" (
    "id" UUID NOT NULL,
    "marketId" UUID NOT NULL,
    "economicTime" TIMESTAMP(3) NOT NULL,
    "oraclePrice" DECIMAL(28,10) NOT NULL,
    "source" TEXT NOT NULL,
    "sourceTime" TIMESTAMP(3),
    "receivedAt" TIMESTAMP(3) NOT NULL,
    "provenance" JSONB,
    "integrityHash" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "FundingOracleObservation_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "FundingOracleObservation_marketId_economicTime_source_key" ON "FundingOracleObservation"("marketId", "economicTime", "source");
CREATE INDEX "FundingOracleObservation_marketId_economicTime_idx" ON "FundingOracleObservation"("marketId", "economicTime");

-- CL-02 / CL-03: oracle provenance and retry scheduling on funding payments
ALTER TABLE "FundingPayment"
  ADD COLUMN "oracleSource" TEXT,
  ADD COLUMN "oracleObservationId" UUID,
  ADD COLUMN "referenceAttempts" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "nextAttemptAt" TIMESTAMP(3);

-- RK-02: RESET_PENDING hold on the account
ALTER TABLE "TradingAccount"
  ADD COLUMN "resetHoldSince" TIMESTAMP(3),
  ADD COLUMN "resetHoldBoundary" TIMESTAMP(3),
  ADD COLUMN "resetHoldReason" TEXT,
  ADD COLUMN "resetHoldEscalatedAt" TIMESTAMP(3),
  ADD COLUMN "resetHoldApprovedBy" TEXT,
  ADD COLUMN "resetHoldApprovedAt" TIMESTAMP(3);

-- RK-03: durable readiness / recovery state
CREATE TABLE "SystemReadiness" (
    "id" TEXT NOT NULL,
    "state" TEXT NOT NULL,
    "reason" TEXT,
    "instanceId" TEXT,
    "details" JSONB,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "SystemReadiness_pkey" PRIMARY KEY ("id")
);