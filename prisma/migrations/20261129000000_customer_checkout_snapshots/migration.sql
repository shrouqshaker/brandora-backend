-- Additive, nullable snapshots preserve historical orders without inventing addresses.
ALTER TABLE "Order"
  ADD COLUMN "customerName" VARCHAR(200),
  ADD COLUMN "customerPhone" VARCHAR(20),
  ADD COLUMN "shippingAddress" VARCHAR(1000),
  ADD COLUMN "checkoutSnapshot" VARCHAR(64);

-- PostgreSQL permits multiple NULLs: existing owner-created orders are unaffected.
CREATE UNIQUE INDEX "Order_checkoutSnapshot_key" ON "Order"("checkoutSnapshot");
