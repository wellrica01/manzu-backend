-- A-03b: TOTP replay protection and recovery codes (Doc 3 4.4, 4.7). Idempotent; run twice before merge.
-- mfaSecretEnc (sec-01) now holds an AES-256-GCM envelope "v1.<keyId>.<iv>.<tag>.<ct>"; never plaintext.
-- mfaLastStep            last accepted 30-second TOTP time-step; a code is accepted only for a newer step.
-- recoveryReviewPending  set when a recovery code is used; cleared when codes are regenerated (enforced in A-03d).
-- AdminRecoveryCode      single-use codes, stored as HMAC-SHA256 hashes (never the code).

ALTER TABLE "AdminUser"
  ADD COLUMN IF NOT EXISTS "mfaLastStep"           INTEGER,
  ADD COLUMN IF NOT EXISTS "recoveryReviewPending" BOOLEAN NOT NULL DEFAULT false;

CREATE TABLE IF NOT EXISTS "AdminRecoveryCode" (
  "id"        SERIAL        PRIMARY KEY,
  "adminId"   INTEGER       NOT NULL,
  "codeHash"  VARCHAR(64)   NOT NULL,
  "usedAt"    TIMESTAMP(3),
  "createdAt" TIMESTAMP(3)  NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "AdminRecoveryCode_adminId_fkey"
    FOREIGN KEY ("adminId") REFERENCES "AdminUser"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS "AdminRecoveryCode_admin_hash_key" ON "AdminRecoveryCode"("adminId", "codeHash");
CREATE INDEX        IF NOT EXISTS "AdminRecoveryCode_admin_idx"      ON "AdminRecoveryCode"("adminId");
