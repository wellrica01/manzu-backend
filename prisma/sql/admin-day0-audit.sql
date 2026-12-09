-- A-01 Day-0 audit: READ-ONLY. Run against production with: psql -f admin-day0-audit.sql
-- Purpose: name every AdminUser row. Anyone the owner cannot name is disabled and investigated.
-- If any unknown row existed, rotate JWT_SECRET_ADMIN and treat the period as an incident (Doc 3 4.1.4).
-- Nothing here writes. Save the output with the date; it is the A-01 evidence.

SELECT
  a."id",
  a."email",
  a."name",
  a."role",
  a."createdAt",
  a."lastLoginAt",
  a."disabledAt",
  a."mfaEnrolledAt",
  a."failedAttempts",
  (SELECT COUNT(*) FROM "AdminRoleGrant" g
     WHERE g."adminId" = a."id" AND g."revokedAt" IS NULL)       AS active_grants,
  (SELECT COUNT(*) FROM "AdminRefreshToken" t
     WHERE t."adminId" = a."id" AND t."revokedAt" IS NULL
       AND t."expiresAt" > NOW())                                 AS live_refresh_tokens
FROM "AdminUser" a
ORDER BY a."createdAt" ASC;

-- Rows created in the last 90 days: the window a public registration route could have been abused.
SELECT "id", "email", "name", "role", "createdAt", "lastLoginAt"
FROM "AdminUser"
WHERE "createdAt" > NOW() - INTERVAL '90 days'
ORDER BY "createdAt" DESC;