// src/routes/admin-auth.js
// Admin authentication (Doc 3 A-02). Mounted at /api/admin/auth, before the admin router.
//
//   POST /login    email + password -> { mfaRequired, challengeToken } (admin with MFA),
//                                       or { token } and a refresh cookie (no MFA yet, not enforced)
//   POST /mfa      challenge + code  -> { token } and a refresh cookie  (A-03d)
//   POST /refresh  refresh cookie    -> { token } and a rotated refresh cookie
//   POST /logout   refresh cookie    -> session revoked server-side, cookie cleared
//
// Signed-in self-service (A-03d), all needing a valid admin session:
//   GET  /security         the caller's own MFA / password facts
//   POST /step-up          a fresh code -> a 5-minute T3 token bound to one request
//   POST /password         change password           (T3: admin.password.change)
//   POST /recovery-codes   regenerate recovery codes (T3: admin.recovery_codes.regenerate)
//
// The refresh token is never in a response body and never read from one. Every response is no-store.

const express = require('express');
const z = require('zod');
const { publicRoute } = require('../core/authz/public-route');
const { selfService } = require('../core/authz/self-service-route');
const { requireAdminStepUp } = require('../core/authz/require-admin-stepup');
const { authenticateAdmin } = require('../middleware/auth');
const { authLimiter, sessionLimiter } = require('../middleware/rate-limiting');
const { sendError } = require('../core/errors/send-error');
const adminAuthService = require('../domains/auth/admin/admin-auth.service');
const adminSession = require('../domains/auth/admin/admin-session.service');
const adminMfa = require('../domains/auth/admin/admin-mfa.service');
const adminStepUp = require('../domains/auth/admin/admin-stepup.service');
const adminPasswordService = require('../domains/auth/admin/admin-password.service');
const adminSecurity = require('../domains/auth/admin/admin-security.service');
const { T3_SCOPES } = require('../domains/auth/admin/admin-stepup.core');
const cookie = require('../domains/auth/admin/admin-cookie');
const { adminLoginSchema } = require('../utils/adminValidation');

const router = express.Router();

router.use((req, res, next) => {
  res.setHeader('Cache-Control', 'no-store');
  next();
});

const ACCESS_EXPIRES_IN = 15 * 60;

const mfaSchema = z.object({ challengeToken: z.string().min(20).max(2048), code: z.string().min(6).max(16) }).strict();
const stepUpSchema = z.object({
  code: z.string().min(6).max(16),
  scope: z.enum(T3_SCOPES),
  method: z.enum(['POST', 'PUT', 'PATCH', 'DELETE']),
  path: z.string().min(1).max(200),
  body: z.record(z.any()).optional(),
}).strict();
const passwordSchema = z.object({ newPassword: z.string().min(1).max(256) }).strict();
const emptySchema = z.object({}).strict();

function failWith(res, error, label) {
  const status = Number.isInteger(error && error.status) ? error.status : 500;
  if (error && typeof error.retryAfterMs === 'number' && error.retryAfterMs > 0) {
    res.setHeader('Retry-After', String(Math.max(1, Math.ceil(error.retryAfterMs / 1000))));
  }
  if (status >= 500) {
    console.error(label, { message: error && error.message });
    return sendError(res, 500, 'INTERNAL_ERROR', 'Internal server error');
  }
  // Only a refused password explains itself. Any other internal `reason` (idle, reuse, ...) stays in the logs.
  const details = error && error.code === 'PASSWORD_REJECTED' ? { reason: error.reason, suggestions: error.suggestions } : undefined;
  return sendError(res, status, error.code, error.message, details);
}

function sendSession(res, { token, refreshToken, admin, recoveryReviewRequired }) {
  cookie.setRefreshCookie(res, refreshToken);
  return res.status(200).json({
    message: 'Admin login successful',
    token,
    expiresIn: ACCESS_EXPIRES_IN,
    admin: { id: admin.id, email: admin.email, name: admin.name, role: admin.role && admin.role.toUpperCase() },
    ...(recoveryReviewRequired ? { recoveryReviewRequired: true } : {}),
  });
}

const adminActor = (req) => ({ type: 'admin', id: req.user.adminId, label: 'admin:' + req.user.adminId, role: req.user.role || null });

router.post('/login', publicRoute('Admin sign-in: the credentials are the authentication'), authLimiter, async (req, res) => {
  try {
    const { email, password } = adminLoginSchema.parse(req.body);
    const result = await adminAuthService.loginAdmin({ email, password, meta: cookie.requestMeta(req) });
    if (result.mfaRequired) {
      // No session and no cookie yet: the second factor comes next (POST /mfa).
      return res.status(200).json({ mfaRequired: true, challengeToken: result.challengeToken, expiresIn: result.expiresIn });
    }
    return sendSession(res, result);
  } catch (error) {
    if (error instanceof z.ZodError) return sendError(res, 400, 'VALIDATION_ERROR', 'Validation error', error.errors);
    return failWith(res, error, 'Admin login error:');
  }
});

router.post('/mfa', publicRoute('Admin second factor: the short-lived challenge token plus a fresh code are the authentication'), authLimiter, async (req, res) => {
  try {
    const { challengeToken, code } = mfaSchema.parse(req.body);
    const result = await adminAuthService.completeMfaLogin({ challengeToken, code, meta: cookie.requestMeta(req) });
    return sendSession(res, result);
  } catch (error) {
    if (error instanceof z.ZodError) return sendError(res, 400, 'VALIDATION_ERROR', 'Validation error');
    return failWith(res, error, 'Admin MFA login error:');
  }
});

router.post('/refresh', publicRoute('Admin token refresh: authenticated by the HttpOnly refresh cookie'), sessionLimiter, async (req, res) => {
  const raw = cookie.readRefreshCookie(req);
  if (!raw) return sendError(res, 401, 'SESSION_REVOKED');
  try {
    const result = await adminSession.refreshSession(raw, cookie.requestMeta(req).deviceInfo, cookie.requestMeta(req));
    cookie.setRefreshCookie(res, result.refreshToken);
    return res.status(200).json({ token: result.token, expiresIn: ACCESS_EXPIRES_IN });
  } catch (error) {
    cookie.clearRefreshCookie(res);
    return failWith(res, error, 'Admin refresh error:');
  }
});

router.post('/logout', publicRoute('Admin sign-out: idempotent, keyed by the refresh cookie'), sessionLimiter, async (req, res) => {
  const raw = cookie.readRefreshCookie(req);
  try {
    if (raw) await adminSession.logout(raw);
  } catch (error) {
    console.error('Admin logout error:', { message: error && error.message });
  }
  cookie.clearRefreshCookie(res);
  return res.status(200).json({ message: 'Logged out' });
});

const SELF = 'Own account: any signed-in admin manages their own sign-in security';

router.get('/security', selfService(SELF), authenticateAdmin, async (req, res) => {
  try {
    return res.status(200).json(await adminSecurity.getSecurity(req.user.adminId));
  } catch (error) {
    return failWith(res, error, 'Admin security status error:');
  }
});

router.post('/step-up', selfService(SELF), authenticateAdmin, sessionLimiter, async (req, res) => {
  try {
    const input = stepUpSchema.parse(req.body);
    const result = await adminStepUp.grant({ adminId: req.user.adminId, sessionId: req.user.sid, ...input, actor: adminActor(req) });
    return res.status(200).json({ stepUpToken: result.stepUpToken, expiresIn: result.expiresIn, scope: result.scope });
  } catch (error) {
    if (error instanceof z.ZodError) return sendError(res, 400, 'VALIDATION_ERROR', 'Validation error');
    return failWith(res, error, 'Admin step-up error:');
  }
});

router.post('/password', selfService(SELF), authenticateAdmin, requireAdminStepUp('admin.password.change'), async (req, res) => {
  try {
    const { newPassword } = passwordSchema.parse(req.body);
    await adminPasswordService.setPassword({ adminId: req.user.adminId, newPassword, via: 'change', actor: adminActor(req), revokeSessions: true });
    // Every session ended, this one included: the person signs in again with the new password and a code.
    cookie.clearRefreshCookie(res);
    return res.status(200).json({ message: 'Password changed. Please sign in again.', signedOut: true });
  } catch (error) {
    if (error instanceof z.ZodError) return sendError(res, 400, 'VALIDATION_ERROR', 'Validation error');
    return failWith(res, error, 'Admin password change error:');
  }
});

router.post('/recovery-codes', selfService(SELF), authenticateAdmin, requireAdminStepUp('admin.recovery_codes.regenerate'), async (req, res) => {
  try {
    emptySchema.parse(req.body || {});
    const { recoveryCodes } = await adminMfa.regenerateRecoveryCodes({ adminId: req.user.adminId, actor: adminActor(req) });
    return res.status(200).json({ recoveryCodes });
  } catch (error) {
    if (error instanceof z.ZodError) return sendError(res, 400, 'VALIDATION_ERROR', 'Validation error');
    return failWith(res, error, 'Admin recovery codes error:');
  }
});

module.exports = router;