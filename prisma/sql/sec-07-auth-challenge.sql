-- prisma/sql/sec-07-auth-challenge.sql
-- P-16 C2 (5 Dec 2026): nonces for device-bound login and T3 step-up.
--
-- One row per open challenge. The client signs the nonce with its device
-- private key; the server verifies against UserDevice.publicKey and marks
-- the row usedAt = now(). A second challenge for the same (userId, deviceId)
-- invalidates the open row (the partial unique index ensures only one live
-- challenge per device).
--
-- 60-second TTL is enforced in the service (expiresAt). A row past its TTL
-- is unusable; the cleanup is opportunistic (delete-on-issue).

CREATE TABLE IF NOT EXISTS "AuthChallenge" (
  "id"        serial PRIMARY KEY,
  "userId"    integer NOT NULL,
  "deviceId"  varchar(64) NOT NULL,
  "nonce"     varchar(64) NOT NULL,
  "expiresAt" timestamptz NOT NULL,
  "usedAt"    timestamptz,
  "createdAt" timestamptz NOT NULL DEFAULT now()
);

-- Only one open challenge per (user, device). A second POST /auth/challenge
-- updates the row in place (new nonce, new expiry); usedAt stays null until
-- verification. Partial index lets old used/expired rows accumulate for
-- forensics and be cleaned up by a job.
CREATE UNIQUE INDEX IF NOT EXISTS "AuthChallenge_user_device_open"
  ON "AuthChallenge"("userId", "deviceId")
  WHERE "usedAt" IS NULL;

CREATE INDEX IF NOT EXISTS "AuthChallenge_expiresAt_idx"
  ON "AuthChallenge"("expiresAt");