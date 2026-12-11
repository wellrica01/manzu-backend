-- A-03c: admin account states and invitation links (Doc 3 4.1, 4.2, 4.8). Idempotent; run twice before merge.
--
-- AdminUser.activatedAt  NULL = INVITED (cannot sign in), set = ACTIVE. DISABLED stays disabledAt.
--   Every row that exists when this column is first added is an account the owner already named in
--   the A-01 day-0 audit, so it is backfilled as ACTIVE. The backfill runs ONLY when the column is
--   created, so re-running this file never activates an invited account.
-- AdminInvitation        single-use links (purpose INVITE or ENROL), stored as HMAC-SHA256 hashes.
--   At most one LIVE link per admin (partial unique index): issuing a new one revokes the old first.

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'AdminUser' AND column_name = 'activatedAt'
  ) THEN
    ALTER TABLE "AdminUser" ADD COLUMN "activatedAt" TIMESTAMP(3);
    UPDATE "AdminUser" SET "activatedAt" = COALESCE("createdAt", CURRENT_TIMESTAMP);
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS "AdminInvitation" (
  "id"             SERIAL        PRIMARY KEY,
  "adminId"        INTEGER       NOT NULL,
  "tokenHash"      VARCHAR(64)   NOT NULL,
  "purpose"        VARCHAR(8)    NOT NULL CHECK ("purpose" IN ('INVITE', 'ENROL')),
  "roles"          TEXT[]        NOT NULL DEFAULT '{}',
  "expiresAt"      TIMESTAMP(3)  NOT NULL,
  "passwordSetAt"  TIMESTAMP(3),
  "usedAt"         TIMESTAMP(3),
  "revokedAt"      TIMESTAMP(3),
  "createdBy"      INTEGER,
  "createdByLabel" VARCHAR(120)  NOT NULL,
  "createdAt"      TIMESTAMP(3)  NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "AdminInvitation_adminId_fkey"
    FOREIGN KEY ("adminId") REFERENCES "AdminUser"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS "AdminInvitation_tokenHash_key" ON "AdminInvitation"("tokenHash");
CREATE INDEX        IF NOT EXISTS "AdminInvitation_admin_idx"     ON "AdminInvitation"("adminId");
CREATE UNIQUE INDEX IF NOT EXISTS "AdminInvitation_one_live_key"
  ON "AdminInvitation"("adminId") WHERE "usedAt" IS NULL AND "revokedAt" IS NULL;
