BEGIN;
ALTER TABLE "Order" ADD COLUMN "completedAt" TIMESTAMP(3),
ADD COLUMN "completedByUserId" UUID, ADD COLUMN "cancelledByUserId" UUID;
ALTER TABLE "Conversation" ADD COLUMN "orderSuggestion" JSONB,
ADD COLUMN "purchaseRevision" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN "purchaseUpdatedAt" TIMESTAMP(3), ADD COLUMN "purchaseUpdateMessageId" UUID;
-- Preserve existing intent timestamps as the initial anti-replay watermark.
UPDATE "Conversation" SET "purchaseUpdatedAt" = "purchaseIntentAt",
"purchaseUpdateMessageId" = "purchaseMessageId" WHERE "purchaseIntentAt" IS NOT NULL;
COMMIT;
