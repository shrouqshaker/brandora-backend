-- Preserve historical selling prices and totals. The historical catalog price
-- cannot be reconstructed; use the saved price, never today's catalog.
BEGIN;
ALTER TABLE "Order" ADD COLUMN "version" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "OrderItem" ADD COLUMN "catalogUnitPrice" DECIMAL(12,2),
ADD COLUMN "isCustomPrice" BOOLEAN NOT NULL DEFAULT false;
UPDATE "OrderItem" SET "catalogUnitPrice" = "unitPrice";
-- Keep nullable during rolling upgrades: older application versions omit this
-- column. Readers fall back to unitPrice; new writers always populate it.
COMMIT;
