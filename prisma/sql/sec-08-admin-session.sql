-- A-02a: admin session lifetimes (Doc 3 4.5). Idempotent; run twice before merge.
-- familyStartedAt  start of the session family; absolute 8h limit is measured from here.
-- lastSeenAt       last authenticated request on the family; idle 15 min is measured from here.
-- Only the live (unrevoked, unrotated) row of a family carries a current lastSeenAt.

ALTER TABLE "AdminRefreshToken" ADD COLUMN IF NOT EXISTS "familyStartedAt" TIMESTAMP(3);
ALTER TABLE "AdminRefreshToken" ADD COLUMN IF NOT EXISTS "lastSeenAt"      TIMESTAMP(3);

UPDATE "AdminRefreshToken" SET "familyStartedAt" = "createdAt" WHERE "familyStartedAt" IS NULL;
UPDATE "AdminRefreshToken" SET "lastSeenAt"      = "createdAt" WHERE "lastSeenAt" IS NULL;

CREATE INDEX IF NOT EXISTS "AdminRefreshToken_live_idx"
  ON "AdminRefreshToken"("adminId", "revokedAt", "expiresAt");
