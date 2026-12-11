/**
 * ADMIN STEP-UP CORE (A-03d, Doc 3 4.6)
 *
 * Turns a fresh authenticator code (TOTP, or a recovery code when the device is lost) into a
 * five-minute, single-use T3 token bound to ONE request (method + path + body hash), one
 * admin and one session. The guard that consumes it is core/authz/require-admin-stepup.js.
 *
 * Wrong codes are throttled (five per five minutes, then a 15-minute lock) and audited. The
 * code check is the same atomic claim as login (a TOTP step can be used once), so the code
 * that unlocked a sign-in cannot also unlock an action.
 */

const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const { hashPayload } = require('../../../core/authz/payload-hash');
const { getSecretFor } = require('../../../utils/env-validator');

const TTL_SECONDS = 5 * 60;
const ISSUER = 'manzu';
const AUDIENCE = 'admin-stepup';

/** Every admin action that needs T3. A-04 and A-06 add their scopes here as they decorate routes. */
const T3_SCOPES = Object.freeze(['admin.password.change', 'admin.recovery_codes.regenerate']);

function fail(status, code, message, extra) {
  const error = new Error(message);
  error.status = status;
  error.code = code;
  if (extra) Object.assign(error, extra);
  return error;
}

function signStepUpToken({ adminId, sessionId, scope, payloadHash }) {
  return jwt.sign(
    { adminId, sid: sessionId, scope, tier: 'T3', ph: payloadHash, jti: crypto.randomUUID() },
    getSecretFor('stepup'),
    { algorithm: 'HS256', expiresIn: TTL_SECONDS, issuer: ISSUER, audience: AUDIENCE }
  );
}

function createAdminStepUpCore({ mfa, throttle, record, db, sign = signStepUpToken, scopes = T3_SCOPES }) {
  async function grant({ adminId, sessionId, code, scope, method, path, body, actor }) {
    if (!adminId || !sessionId) throw fail(401, 'SESSION_REVOKED', 'Session ended');
    if (!scopes.includes(scope)) throw fail(400, 'VALIDATION_ERROR', 'Unknown step-up scope');

    const gate = await throttle.hit({ class: 'stepup', key: 'admin:' + adminId, windowMs: 5 * 60 * 1000, max: 5, lockoutMinutes: 15 });
    if (!gate.allowed) throw fail(429, 'RATE_LIMITED', 'Too many attempts. Please try again later.', { retryAfterMs: gate.retryAfterMs });

    const result = await mfa.verifyCode({ adminId, code, actor });
    if (!result.ok) {
      await record(
        db,
        { action: 'security.stepup.denied', entityType: 'AdminUser', entityId: adminId, severity: 'warning', visibility: 'admin', after: { scope, tier: 'T3', reason: 'bad_code' } },
        { actor }
      );
      throw fail(401, 'INVALID_MFA_CODE', 'That code is not valid. Check the time on your phone and try again.');
    }

    const payloadHash = hashPayload({ method, path, body });
    await record(
      db,
      { action: 'stepup.granted', entityType: 'AdminUser', entityId: adminId, severity: 'info', visibility: 'admin', after: { scope, tier: 'T3' } },
      { actor }
    );
    return { stepUpToken: sign({ adminId, sessionId, scope, payloadHash }), expiresIn: TTL_SECONDS, scope, method: result.method };
  }

  return { grant };
}

module.exports = { createAdminStepUpCore, signStepUpToken, T3_SCOPES, TTL_SECONDS };
