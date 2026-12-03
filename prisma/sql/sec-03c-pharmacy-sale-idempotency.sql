-- sec-03c-pharmacy-sale-idempotency.sql
-- P-09 idempotency for the POS sale. Owner-run before merge.
-- Adds Sale.idempotencyKey and Sale.requestHash so recordSale can detect
-- replays and payload mismatches without the fragile middleware in
-- src/middleware/idempotency.js (which fails open and is outside the tx).
--
-- Idempotent. Run AFTER sec-03b.

ALTER TABLE "Sale"
  ADD COLUMN IF NOT EXISTS "idempotencyKey" VARCHAR(64),
  ADD COLUMN IF NOT EXISTS "requestHash"    VARCHAR(64);

-- Partial unique index: two rows can both have NULL idempotencyKey (old sales,
-- shadow-mode sales without a key), but no two rows can share the same key
-- for the same (pharmacyId, cashierId).
CREATE UNIQUE INDEX IF NOT EXISTS "Sale_pharmacyId_cashierId_idemKey_key"
  ON "Sale" ("pharmacyId", "cashierId", "idempotencyKey")
  WHERE "idempotencyKey" IS NOT NULL;