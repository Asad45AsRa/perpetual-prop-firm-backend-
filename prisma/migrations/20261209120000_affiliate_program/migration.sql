-- Affiliate program: levels, per-affiliate admin overrides, commission hold + withdrawal requests,
-- referral link clicks, dashboard notifications, certificates and giveaway requests.

-- CreateEnum
CREATE TYPE "AffiliateLevel" AS ENUM ('AXIS', 'ONYX', 'APEX');

-- CreateEnum
CREATE TYPE "AffiliateStatus" AS ENUM ('ACTIVE', 'SUSPENDED');

-- CreateEnum
CREATE TYPE "CommissionKind" AS ENUM ('INITIAL', 'RECURRING');

-- CreateEnum
CREATE TYPE "AffiliatePayoutStatus" AS ENUM ('PENDING', 'APPROVED', 'REJECTED', 'PAID');

-- CreateEnum
CREATE TYPE "GiveawayRequestStatus" AS ENUM ('PENDING', 'APPROVED', 'REJECTED', 'FULFILLED');

-- CreateTable
CREATE TABLE "AffiliateProfile" (
    "id" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "name" TEXT,
    "status" "AffiliateStatus" NOT NULL DEFAULT 'ACTIVE',
    "suspendReason" TEXT,
    "suspendedAt" TIMESTAMP(3),
    "levelOverride" "AffiliateLevel",
    "commissionPctOverride" DECIMAL(10,4),
    "recurringPctOverride" DECIMAL(10,4),
    "holdDays" INTEGER,
    "payoutWallet" TEXT,
    "walletUpdatedAt" TIMESTAMP(3),
    "version" INTEGER NOT NULL DEFAULT 1,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "AffiliateProfile_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AffiliatePayout" (
    "id" UUID NOT NULL,
    "affiliateUserId" UUID NOT NULL,
    "amount" DECIMAL(20,8) NOT NULL,
    "asset" TEXT NOT NULL DEFAULT 'USDC',
    "network" TEXT NOT NULL DEFAULT 'BEP20',
    "walletAddress" TEXT NOT NULL,
    "status" "AffiliatePayoutStatus" NOT NULL DEFAULT 'PENDING',
    "holdUntil" TIMESTAMP(3) NOT NULL,
    "txHash" TEXT,
    "explorerUrl" TEXT,
    "reviewedById" UUID,
    "reviewedAt" TIMESTAMP(3),
    "rejectReason" TEXT,
    "paidAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "AffiliatePayout_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ReferralClick" (
    "id" UUID NOT NULL,
    "affiliateUserId" UUID NOT NULL,
    "visitorHash" TEXT NOT NULL,
    "day" DATE NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ReferralClick_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AffiliateNotification" (
    "id" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "type" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "body" TEXT NOT NULL,
    "href" TEXT,
    "readAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AffiliateNotification_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AffiliateLevelAchievement" (
    "id" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "level" "AffiliateLevel" NOT NULL,
    "source" TEXT NOT NULL,
    "reachedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AffiliateLevelAchievement_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "GiveawayRequest" (
    "id" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "level" "AffiliateLevel" NOT NULL,
    "status" "GiveawayRequestStatus" NOT NULL DEFAULT 'PENDING',
    "note" TEXT,
    "reviewedById" UUID,
    "reviewedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "GiveawayRequest_pkey" PRIMARY KEY ("id")
);

-- AlterTable
ALTER TABLE "Commission"
    ADD COLUMN "kind" "CommissionKind" NOT NULL DEFAULT 'INITIAL',
    ADD COLUMN "ratePct" DECIMAL(10,4) NOT NULL DEFAULT 0,
    ADD COLUMN "baseAmount" DECIMAL(20,8) NOT NULL DEFAULT 0,
    ADD COLUMN "level" "AffiliateLevel",
    ADD COLUMN "referredUserId" UUID,
    ADD COLUMN "holdUntil" TIMESTAMP(3),
    ADD COLUMN "releasedAt" TIMESTAMP(3),
    ADD COLUMN "paidAt" TIMESTAMP(3),
    ADD COLUMN "payoutId" UUID,
    ADD COLUMN "flag" TEXT,
    ADD COLUMN "reason" TEXT,
    ADD COLUMN "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP;

-- Existing commissions: fill the new snapshot columns from their purchase.
-- holdUntil stays NULL on purpose: a commission that is still PENDING keeps waiting for a manual decision
-- (admin approves or rejects it); it is never released automatically.
UPDATE "Commission" c SET
    "baseAmount" = p."amount",
    "referredUserId" = p."userId",
    "ratePct" = CASE WHEN p."amount" > 0 THEN ROUND(c."amount" / p."amount" * 100, 4) ELSE 0 END,
    "releasedAt" = CASE WHEN c."status" IN ('APPROVED', 'PAID') THEN c."createdAt" END,
    "paidAt" = CASE WHEN c."status" = 'PAID' THEN c."createdAt" END
FROM "Purchase" p
WHERE p."id" = c."purchaseId";

-- CreateIndex
CREATE UNIQUE INDEX "AffiliateProfile_userId_key" ON "AffiliateProfile"("userId");

-- CreateIndex
CREATE INDEX "AffiliatePayout_status_createdAt_idx" ON "AffiliatePayout"("status", "createdAt");

-- CreateIndex
CREATE INDEX "AffiliatePayout_affiliateUserId_idx" ON "AffiliatePayout"("affiliateUserId");

-- CreateIndex
CREATE INDEX "ReferralClick_affiliateUserId_createdAt_idx" ON "ReferralClick"("affiliateUserId", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "ReferralClick_affiliateUserId_visitorHash_day_key" ON "ReferralClick"("affiliateUserId", "visitorHash", "day");

-- CreateIndex
CREATE INDEX "AffiliateNotification_userId_createdAt_idx" ON "AffiliateNotification"("userId", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "AffiliateLevelAchievement_userId_level_key" ON "AffiliateLevelAchievement"("userId", "level");

-- CreateIndex
CREATE INDEX "GiveawayRequest_status_createdAt_idx" ON "GiveawayRequest"("status", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "GiveawayRequest_userId_level_key" ON "GiveawayRequest"("userId", "level");

-- CreateIndex
CREATE INDEX "Commission_affiliateUserId_status_idx" ON "Commission"("affiliateUserId", "status");

-- CreateIndex
CREATE INDEX "Commission_status_holdUntil_idx" ON "Commission"("status", "holdUntil");

-- CreateIndex
CREATE INDEX "Commission_payoutId_idx" ON "Commission"("payoutId");

-- CreateIndex
CREATE INDEX "Commission_referredUserId_idx" ON "Commission"("referredUserId");

-- CreateIndex
CREATE INDEX "Commission_createdAt_idx" ON "Commission"("createdAt");

-- AddForeignKey
ALTER TABLE "AffiliateProfile" ADD CONSTRAINT "AffiliateProfile_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Commission" ADD CONSTRAINT "Commission_referredUserId_fkey" FOREIGN KEY ("referredUserId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Commission" ADD CONSTRAINT "Commission_payoutId_fkey" FOREIGN KEY ("payoutId") REFERENCES "AffiliatePayout"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AffiliatePayout" ADD CONSTRAINT "AffiliatePayout_affiliateUserId_fkey" FOREIGN KEY ("affiliateUserId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ReferralClick" ADD CONSTRAINT "ReferralClick_affiliateUserId_fkey" FOREIGN KEY ("affiliateUserId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AffiliateNotification" ADD CONSTRAINT "AffiliateNotification_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AffiliateLevelAchievement" ADD CONSTRAINT "AffiliateLevelAchievement_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "GiveawayRequest" ADD CONSTRAINT "GiveawayRequest_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;