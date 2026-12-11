// src/core/authz/require-admin-stepup.js
// requireAdminStepUp(scope) - Doc 3 4.6 (T3) for admin actions. Verifies the X-Step-Up header:
//   * a token issued by POST /api/admin/auth/step-up after a FRESH TOTP (or recovery) code;
//   * audience "admin-stepup", so a pharmacy step-up token can never satisfy it, nor this one theirs;
//   * exactly this scope, this admin and this session (a different device or login cannot reuse it);
//   * bound to the hash of THIS request's method, path and body: a code for one action cannot
//     authorise another, or the same action with different values;
//   * single use: the jti is consumed, so a captured token cannot be replayed inside its 5 minutes.
// Always enforcing (no log/off mode): it is only put on routes that are new in A-03d or later.
// Missing or expired -> 403 STEP_UP_REQUIRED (the web opens the MFA dialog and replays).
// Anything else wrong -> 403 STEP_UP_INVALID.

const jwt = require('jsonwebtoken');
const { getSecretFor } = require('../../utils/env-validator');
const { sendError } = require('../errors/send-error');
const throttle = require('../throttle');
const { hashRequest } = require('./payload-hash');

const ISSUER = 'manzu';
const AUDIENCE = 'admin-stepup';

function readToken(req) {
  const raw = req.headers && req.headers['x-step-up'];
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  return trimmed && trimmed.length <= 4096 ? trimmed : null;
}

async function consume(jti) {
  const result = await throttle.hit({ class: 'stepup_jti', key: 'admin:' + jti, windowMs: 5 * 60 * 1000, max: 1, lockoutMinutes: 5 });
  return result.allowed;
}

function requireAdminStepUp(scope) {
  if (!scope || typeof scope !== 'string') throw new TypeError('requireAdminStepUp(scope): scope is required');

  const middleware = async function requireAdminStepUpMiddleware(req, res, next) {
    const extra = { tier: 'T3', scope };
    const raw = readToken(req);
    if (!raw) return sendError(res, 403, 'STEP_UP_REQUIRED', 'Confirm with your authenticator code to continue.', extra);

    let decoded;
    try {
      decoded = jwt.verify(raw, getSecretFor('stepup'), { algorithms: ['HS256'], issuer: ISSUER, audience: AUDIENCE });
    } catch (error) {
      if (error && error.name === 'TokenExpiredError') return sendError(res, 403, 'STEP_UP_REQUIRED', 'Confirm with your authenticator code to continue.', extra);
      return sendError(res, 403, 'STEP_UP_INVALID', 'The confirmation is no longer valid.', extra);
    }

    const user = req.user || {};
    const invalid = () => sendError(res, 403, 'STEP_UP_INVALID', 'The confirmation is no longer valid.', extra);

    if (decoded.scope !== scope || decoded.tier !== 'T3') return invalid();
    // STRICT: both sides must be present and equal. A token with no session or no admin binds to nothing.
    if (!user.adminId || !decoded.adminId || Number(user.adminId) !== Number(decoded.adminId)) return invalid();
    if (!user.sid || !decoded.sid || user.sid !== decoded.sid) return invalid();
    if (!decoded.ph || decoded.ph !== hashRequest(req)) return invalid();

    if (!(await consume(decoded.jti))) return invalid();
    return next();
  };

  middleware.policy = Object.freeze({ type: 'stepup', scope });
  return middleware;
}

module.exports = { requireAdminStepUp };
