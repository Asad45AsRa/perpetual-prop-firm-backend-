-- Checkout corrections (CHK-06): versioned product plans and the frozen quote on each purchase
DROP INDEX "Plan_productKey_key";
ALTER TABLE "Plan" ADD COLUMN "productVersion" INTEGER;
UPDATE "Plan" SET "productVersion" = 1 WHERE "productKey" IS NOT NULL;
CREATE UNIQUE INDEX "Plan_productKey_productVersion_key" ON "Plan"("productKey", "productVersion");

ALTER TABLE "Purchase" ADD COLUMN "productSnapshot" JSONB;
