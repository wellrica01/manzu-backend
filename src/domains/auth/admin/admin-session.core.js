/**
 * ADMIN SESSION CORE (A-02)
 *
 * Doc 3 4.5 as code, built on the shared session factory (Doc 1 F4) with the repository
 * injected so it runs without Prisma:
 *
 *   access token   15 minutes, aud=admin, iss=manzu, claims adminId, sid, tv, jti
 *   refresh token  opaque, rotating, one family per session, reuse revokes the family
 *   idle timeout   15 minutes without an authenticated request
 *   absolute       8 hours from sign-in; rotating never extends it
 *   concurrency    3 sessions per admin; the oldest is revoked when a fourth starts
 *
 * Every refresh failure surfaces as SESSION_REVOKED (or ACCOUNT_SUSPENDED / ACCOUNT_LOCKED),
 * with a `reason` for logs. The caller never learns which check failed.
 */

const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const { createSessionService, defaultHashToken } = require('../session/session-service.factory');

const ACCESS_TTL_SECONDS = 15 * 60;
const IDLE_MS = 15 * 60 * 1000;
const ABSOLUTE_MS = 8 * 60 * 60 * 1000;
const MAX_SESSIONS = 3;
const ISSUER = 'manzu';
const AUDIENCE = 'admin';

function authError(status, code, message, reason) {
  const error = new Error(message);
  error.status = status;
  error.code = code;
  if (reason) error.reason = reason;
  return error;
}

function createAdminSessionCore({ repository, getSecret, notify = () => {} }) {
  if (!repository) throw new TypeError('createAdminSessionCore: repository is required');
  if (typeof getSecret !== 'function') throw new TypeError('createAdminSessionCore: getSecret is required');

  function signAccessToken(admin, familyId, opts = {}) {
    const nowSec = Math.floor(Date.now() / 1000);
    let exp = nowSec + ACCESS_TTL_SECONDS;
    // An access token never outlives the session's absolute end.
    if (opts.sessionEndsAt) exp = Math.min(exp, Math.floor(new Date(opts.sessionEndsAt).getTime() / 1000));
    return jwt.sign(
      {
        adminId: admin.id,
        role: admin.role,
        sid: familyId,
        tv: admin.tokenVersion ?? 0,
        jti: crypto.randomUUID(),
        client: opts.client || 'web',
        iat: nowSec,
        exp,
      },
      getSecret(),
      { algorithm: 'HS256', issuer: ISSUER, audience: AUDIENCE }
    );
  }

  // The absolute end is fixed when the family starts; rotation carries it forward unchanged.
  function nextRefreshExpiry(previousRow) {
    return previousRow ? new Date(previousRow.expiresAt) : new Date(Date.now() + ABSOLUTE_MS);
  }

  async function assertRefreshAllowed(row) {
    const admin = row.AdminUser;
    if (!admin) {
      await repository.revokeFamily(row.familyId);
      throw authError(401, 'SESSION_REVOKED', 'Session ended', 'admin_missing');
    }
    if (admin.disabledAt) {
      await repository.revokeFamily(row.familyId);
      throw authError(403, 'ACCOUNT_SUSPENDED', 'Account disabled', 'disabled');
    }
    if (admin.lockedUntil && new Date(admin.lockedUntil) > new Date()) {
      throw authError(403, 'ACCOUNT_LOCKED', 'Account locked', 'locked');
    }
    const lastSeen = row.lastSeenAt || row.createdAt;
    if (Date.now() - new Date(lastSeen).getTime() > IDLE_MS) {
      await repository.revokeFamily(row.familyId);
      throw authError(401, 'SESSION_REVOKED', 'Session ended', 'idle');
    }
  }

  const service = createSessionService({
    repository,
    signAccess: signAccessToken,
    hashToken: defaultHashToken,
    audience: AUDIENCE,
    nextRefreshExpiry,
    assertRefreshAllowed,
  });

  /** Starts a session for an admin whose credentials (and, from A-03, MFA) have been verified. */
  async function startSession(admin, deviceInfo, meta = {}) {
    await repository.revokeExtraFamilies(admin.id, MAX_SESSIONS - 1);
    return service.startSession(admin, deviceInfo, {}, meta);
  }

  async function refreshSession(rawRefreshToken, deviceInfo, meta = {}) {
    try {
      return await service.refreshSession(rawRefreshToken, deviceInfo, {}, meta);
    } catch (err) {
      if (err.code === 'REFRESH_TOKEN_REUSED') {
        let adminId = null;
        try {
          const row = await repository.findRefreshTokenByHash(defaultHashToken(rawRefreshToken));
          adminId = row ? row.adminId : null;
        } catch (_) { /* alerting must not depend on a second read succeeding */ }
        try {
          notify({ action: 'security.refresh_token.reused', severity: 'critical', entityType: 'AdminUser', entityId: adminId, after: { audience: 'admin' } });
        } catch (_) { /* never break the rejection on the alert path */ }
        throw authError(401, 'SESSION_REVOKED', 'Session ended', 'reused');
      }
      if (err.code === 'INVALID_REFRESH_TOKEN') throw authError(401, 'SESSION_REVOKED', 'Session ended', 'invalid');
      if (err.code === 'REFRESH_TOKEN_EXPIRED') throw authError(401, 'SESSION_REVOKED', 'Session ended', 'absolute');
      throw err;
    }
  }

  return {
    startSession,
    refreshSession,
    logout: service.logout,
    revokeAllForAdmin: service.revokeAllForUser,
    bumpTokenVersionAndRevoke: (adminId) => repository.bumpTokenVersionAndRevoke(adminId),
    touchSession: (familyId) => repository.touchSession(familyId),
    listSessions: (adminId) => repository.listLiveSessions(adminId),
    signAccessToken,
    constants: { ACCESS_TTL_SECONDS, IDLE_MS, ABSOLUTE_MS, MAX_SESSIONS, ISSUER, AUDIENCE },
  };
}

module.exports = { createAdminSessionCore, authError };