// src/routes/admin-invitations.js
// Admin invitation and first-enrolment flow (Doc 3 A-03c, 4.2). Mounted at
// /api/admin/invitations, before the admin router. Every route is public in the
// authentication sense: the single-use link token in the BODY is the credential.
//
//   POST /inspect      { token }                  -> { email, name, purpose, expiresAt, step }
//   POST /password     { token, password }        -> { step: 'MFA' }
//   POST /mfa/begin    { token }                  -> { secret, otpauthUri }   (shown once)
//   POST /complete     { token, code }            -> { recoveryCodes, next }  (shown once)
//
// The token is never in a URL path or query string; the link carries it in the fragment.
// Responses are never cacheable because two of them carry secrets.

const express = require('express');
const z = require('zod');
const { publicRoute } = require('../core/authz/public-route');
const { authLimiter } = require('../middleware/rate-limiting');
const { sendError } = require('../core/errors/send-error');
const invitations = require('../domains/auth/admin/admin-invitation.service');

const router = express.Router();

const tokenField = z.string().length(43);
const schemas = {
  inspect: z.object({ token: tokenField }).strict(),
  password: z.object({ token: tokenField, password: z.string().min(1).max(256) }).strict(),
  begin: z.object({ token: tokenField }).strict(),
  complete: z.object({ token: tokenField, code: z.string().min(6).max(16) }).strict(),
};

router.use((req, res, next) => {
  res.setHeader('Cache-Control', 'no-store');
  next();
});

function failWith(res, error, label) {
  if (error instanceof z.ZodError) return sendError(res, 400, 'VALIDATION_ERROR', 'Invalid request');
  const status = Number.isInteger(error && error.status) ? error.status : 500;
  if (error && typeof error.retryAfterMs === 'number' && error.retryAfterMs > 0) {
    res.setHeader('Retry-After', String(Math.max(1, Math.ceil(error.retryAfterMs / 1000))));
  }
  if (status >= 500) {
    console.error(label, { message: error && error.message });
    return sendError(res, 500, 'INTERNAL_ERROR', 'Internal server error');
  }
  // A password the policy refused carries the reason and the estimator's suggestions.
  // Only a refused password explains itself. Any other internal `reason` (idle, reuse, ...) stays in the logs.
  const details = error && error.code === 'PASSWORD_REJECTED' ? { reason: error.reason, suggestions: error.suggestions } : undefined;
  return sendError(res, status, error.code, error.message, details);
}

function handler(schemaName, action, label) {
  return async (req, res) => {
    try {
      const body = schemas[schemaName].parse(req.body);
      return res.status(200).json(await action(body));
    } catch (error) {
      return failWith(res, error, label);
    }
  };
}

const REASON = 'Invitation link: the single-use token in the body is the authentication';

router.post('/inspect', publicRoute(REASON), authLimiter, handler('inspect', (b) => invitations.inspect(b), 'Invitation inspect error:'));
router.post('/password', publicRoute(REASON), authLimiter, handler('password', (b) => invitations.setPassword(b), 'Invitation password error:'));
router.post('/mfa/begin', publicRoute(REASON), authLimiter, handler('begin', (b) => invitations.beginMfa(b), 'Invitation MFA begin error:'));
router.post('/complete', publicRoute(REASON), authLimiter, handler('complete', (b) => invitations.complete(b), 'Invitation complete error:'));

module.exports = router;
