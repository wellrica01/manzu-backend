-- sec-03b-pharmacy-sales.sql
-- P-09 sales tables. Owner-run before merge. Idempotent.
-- Run AFTER sec-01, sec-02, sec-03a, sec-04.

CREATE TABLE IF NOT EXISTS "PharmacyCounter" (
  "pharmacyId" INTEGER NOT NULL REFERENCES "Pharmacy"("id") ON DELETE CASCADE,
  "name"       VARCHAR(30) NOT NULL,
  "value"      INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY ("pharmacyId", "name")
);

CREATE TABLE IF NOT EXISTS "PosShift" (
  "id"               SERIAL PRIMARY KEY,
  "pharmacyId"       INTEGER NOT NULL REFERENCES "Pharmacy"("id") ON DELETE CASCADE,
  "userId"           INTEGER NOT NULL,
  "openedAt"         TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  "closedAt"         TIMESTAMPTZ(6),
  "openingCashKobo"  BIGINT NOT NULL DEFAULT 0,
  "expectedCashKobo" BIGINT,
  "countedCashKobo"  BIGINT,
  "differenceKobo"   BIGINT
);
CREATE INDEX IF NOT EXISTS "PosShift_pharmacyId_openedAt_idx" ON "PosShift"("pharmacyId", "openedAt");

ALTER TABLE "Sale"
  ADD COLUMN IF NOT EXISTS "cashierId"      INTEGER,
  ADD COLUMN IF NOT EXISTS "receiptNo"      INTEGER,
  ADD COLUMN IF NOT EXISTS "status"         VARCHAR(10) NOT NULL DEFAULT 'COMPLETED',
  ADD COLUMN IF NOT EXISTS "totalKobo"      BIGINT,
  ADD COLUMN IF NOT EXISTS "discountKobo"   BIGINT NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "shiftId"        INTEGER,
  ADD COLUMN IF NOT EXISTS "voidedAt"       TIMESTAMPTZ(6),
  ADD COLUMN IF NOT EXISTS "voidedById"     INTEGER,
  ADD COLUMN IF NOT EXISTS "voidReason"     VARCHAR(40),
  ADD COLUMN IF NOT EXISTS "refundOfSaleId" INTEGER;

UPDATE "Sale" SET "totalKobo" = ROUND("total" * 100)::BIGINT WHERE "totalKobo" IS NULL;

UPDATE "Sale" s SET "receiptNo" = r.rn
  FROM (SELECT id, ROW_NUMBER() OVER (PARTITION BY "pharmacyId" ORDER BY "createdAt", id) AS rn FROM "Sale") r
  WHERE s.id = r.id AND s."receiptNo" IS NULL;

INSERT INTO "PharmacyCounter" ("pharmacyId", "name", "value")
  SELECT "pharmacyId", 'receipt', MAX("receiptNo") FROM "Sale" GROUP BY "pharmacyId"
  ON CONFLICT DO NOTHING;

CREATE UNIQUE INDEX IF NOT EXISTS "Sale_pharmacyId_receiptNo_key" ON "Sale"("pharmacyId", "receiptNo");
CREATE INDEX IF NOT EXISTS "Sale_pharmacyId_cashierId_createdAt_idx" ON "Sale"("pharmacyId", "cashierId", "createdAt");

CREATE TABLE IF NOT EXISTS "SaleItem" (
  "id"             SERIAL PRIMARY KEY,
  "saleId"         INTEGER NOT NULL REFERENCES "Sale"("id") ON DELETE CASCADE,
  "medicationId"   INTEGER NOT NULL,
  "nameSnapshot"   VARCHAR(255) NOT NULL,
  "quantity"       INTEGER NOT NULL CHECK ("quantity" > 0),
  "unitPriceKobo"  BIGINT NOT NULL CHECK ("unitPriceKobo" >= 0),
  "discountKobo"   BIGINT NOT NULL DEFAULT 0,
  "lineTotalKobo"  BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS "SaleItem_saleId_idx" ON "SaleItem"("saleId");
CREATE INDEX IF NOT EXISTS "SaleItem_medicationId_idx" ON "SaleItem"("medicationId");