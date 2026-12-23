-- Dispatch performance & correctness optimization indexes
-- Clean any duplicate PENDING offers on the same order before creating partial unique index
WITH "ranked_pending" AS (
  SELECT "id", ROW_NUMBER() OVER (PARTITION BY "orderId" ORDER BY "createdAt" DESC) AS "rn"
  FROM "RiderOffer"
  WHERE "status" = 'PENDING'
)
UPDATE "RiderOffer"
SET "status" = 'CANCELLED', "respondedAt" = NOW()
WHERE "id" IN (SELECT "id" FROM "ranked_pending" WHERE "rn" > 1);

CREATE UNIQUE INDEX IF NOT EXISTS "RiderOffer_orderId_pending_unique"
  ON "RiderOffer"("orderId")
  WHERE "status" = 'PENDING';

CREATE INDEX IF NOT EXISTS "Order_status_readyAt_idx"
  ON "Order"("status", "readyAt")
  WHERE "status" = 'READY';
