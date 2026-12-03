-- sec-05-pharmacy-activity.sql
-- P-11 activity feed. Owner-run before merge, after sec-04.
-- Adds the two manager-feed indexes on AuditEvent and the digest idempotency
-- column on PharmacySetting. Idempotent. Run twice on each DB to prove it.
--
-- AuditEvent already has (pharmacyId, occurredAt DESC) from sec-02; these
-- two add the actor filter (drill-down) and the severity filter (open alerts).

CREATE INDEX IF NOT EXISTS "AuditEvent_pharm_actor_idx"
  ON "AuditEvent" ("pharmacyId", "actorId", "occurredAt" DESC);

CREATE INDEX IF NOT EXISTS "AuditEvent_pharm_sev_idx"
  ON "AuditEvent" ("pharmacyId", "severity", "occurredAt" DESC);

ALTER TABLE "PharmacySetting"
  ADD COLUMN IF NOT EXISTS "lastDigestOn" date;