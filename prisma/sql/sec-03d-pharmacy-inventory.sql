-- sec-03d-pharmacy-inventory.sql
-- P-10 inventory integrity. Owner-run before merge, after sec-03c.
-- Adds StockAdjustment, PriceHistory columns, MedicationAvailability archive
-- columns, and the non-negative stock check.
--
-- Idempotent. Run twice on each DB to prove it.

-- Stock adjustments: one row per change to MedicationAvailability.stock.
-- Supersedes any interpretation of the stock column as an editable field.
CREATE TABLE IF NOT EXISTS "StockAdjustment" (
  "id"           SERIAL PRIMARY KEY,
  "pharmacyId"   INTEGER NOT NULL REFERENCES "Pharmacy"("id") ON DELETE CASCADE,
  "medicationId" INTEGER NOT NULL,
  "userId"       INTEGER NOT NULL,
  "before"       INTEGER NOT NULL,
  "after"        INTEGER NOT NULL,
  "delta"        INTEGER NOT NULL,
  "reasonCode"   VARCHAR(20) NOT NULL CHECK ("reasonCode" IN (
    'RECEIVED','DAMAGED','EXPIRED','THEFT','COUNT_CORRECTION','RETURNED'
  )),
  "note"         VARCHAR(200),
  "status"       VARCHAR(20) NOT NULL DEFAULT 'APPLIED' CHECK ("status" IN (
    'APPLIED','PENDING_APPROVAL','REJECTED'
  )),
  "approvedById" INTEGER,
  "createdAt"    TIMESTAMP(3) NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS "StockAdjustment_pharmacy_created_idx"
  ON "StockAdjustment" ("pharmacyId", "createdAt" DESC);
CREATE INDEX IF NOT EXISTS "StockAdjustment_medication_idx"
  ON "StockAdjustment" ("medicationId", "createdAt" DESC);
CREATE INDEX IF NOT EXISTS "StockAdjustment_pending_idx"
  ON "StockAdjustment" ("pharmacyId", "status") WHERE "status" = 'PENDING_APPROVAL';

-- Price history: append-only record of every price change. The existing
-- table (from the base schema) only has price + recordedAt; P-10 adds
-- oldPrice and changedById so a row can be attributed.
ALTER TABLE "PriceHistory"
  ADD COLUMN IF NOT EXISTS "oldPrice"    DOUBLE PRECISION,
  ADD COLUMN IF NOT EXISTS "changedById" INTEGER;

-- MedicationAvailability: archive instead of delete. Archived lines
-- disappear from POS and search but keep order and sale references.
ALTER TABLE "MedicationAvailability"
  ADD COLUMN IF NOT EXISTS "archivedAt"   TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "archivedById" INTEGER;

-- Non-negative stock check. Added NOT VALID so existing data is not
-- scanned; run VALIDATE separately after the Day-0 negative-stock query
-- confirms zero rows. P-10's Step 0 (before this file) is:
--   SELECT COUNT(*) FROM "MedicationAvailability" WHERE stock < 0;
-- If > 0, fix those rows first, then run this file, then:
--   ALTER TABLE "MedicationAvailability"
--     VALIDATE CONSTRAINT "MedicationAvailability_stock_nonneg";
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'MedicationAvailability_stock_nonneg') THEN
    ALTER TABLE "MedicationAvailability"
      ADD CONSTRAINT "MedicationAvailability_stock_nonneg"
      CHECK ("stock" IS NULL OR "stock" >= 0) NOT VALID;
  END IF;
END $$;