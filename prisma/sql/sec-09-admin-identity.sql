-- A-03a: admin password hashing version and history (Doc 3 4.3). Idempotent; run twice before merge.
-- passwordHashVersion  1 = legacy bcrypt of the raw password; 2 = bcrypt-12 over HMAC-SHA256(ADMIN_PASSWORD_PEPPER, password).
--                      Existing rows stay 1 and are re-hashed silently at their next successful login.
-- passwordNeedsRecheck set when the breach service was unreachable at set time; cleared by the next recheck (A-03d).
-- AdminPasswordHistory last five password hashes per admin, refused on change.
-- Later A-03 slices append to this file's sibling sec-09b/sec-09c (MFA, recovery codes, invitations).

ALTER TABLE "AdminUser"
  ADD COLUMN IF NOT EXISTS "passwordHashVersion"  SMALLINT   NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS "passwordChangedAt"    TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "passwordNeedsRecheck" BOOLEAN    NOT NULL DEFAULT false;

CREATE TABLE IF NOT EXISTS "AdminPasswordHistory" (
  "id"        SERIAL        PRIMARY KEY,
  "adminId"   INTEGER       NOT NULL,
  "hash"      VARCHAR(100)  NOT NULL,
  "version"   SMALLINT      NOT NULL,
  "createdAt" TIMESTAMP(3)  NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "AdminPasswordHistory_adminId_fkey"
    FOREIGN KEY ("adminId") REFERENCES "AdminUser"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX IF NOT EXISTS "AdminPasswordHistory_admin_created_idx"
  ON "AdminPasswordHistory"("adminId", "createdAt" DESC);
