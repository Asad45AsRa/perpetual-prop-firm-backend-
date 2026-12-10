-- Pay-what-you-choose checkout products
ALTER TABLE "Plan" ADD COLUMN "productKey" TEXT;
CREATE UNIQUE INDEX "Plan_productKey_key" ON "Plan"("productKey");

ALTER TABLE "Purchase" ADD COLUMN "accountSize" DECIMAL(20,8),
ADD COLUMN "customRules" JSONB;
