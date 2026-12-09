// src/routes/admin-auth.js
// Admin authentication (Doc 3 A-02). Mounted at /api/admin/auth, before the admin router.
//
//   POST /login    email + password -> { token } and a refresh cookie
//   POST /refresh  refresh cookie   -> { token } and a rotated refresh cookie
//   POST /logout   refresh cookie   -> session revoked server-side, cookie cleared
//
// The refresh token is never in a response body and never read from one.

const express = require('express');
const z = require('zod');
const { publicRoute } = require('../core/authz/public-route');
const { authLimiter, sessionLimiter } = require('../middleware/rate-limiting');
const { sendError } = require('../core/errors/send-error');
const adminAuthService = require('../domains/auth/admin/admin-auth.service');
const adminSession = require('../domains/auth/admin/admin-session.service');
const cookie = require('../domains/auth/admin/admin-cookie');
const { adminLoginSchema } = require('../utils/adminValidation');

const router = express.Router();

const ACCESS_EXPIRES_IN = 15 * 60;

function failWith(res, error, label) {
  const status = Number.isInteger(error && error.status) ? error.status : 500;
  if (error && typeof error.retryAfterMs === 'number' && error.retryAfterMs > 0) {
    res.setHeader('Retry-After', String(Math.max(1, Math.ceil(error.retryAfterMs / 1000))));
  }
  if (status >= 500) {
    console.error(label, { message: error && error.message });
    return sendError(res, 500, 'INTERNAL_ERROR', 'Internal server error');
  }
  return sendError(res, status, error.code, error.message);
}

router.post('/login', publicRoute('Admin sign-in: the credentials are the authentication'), authLimiter, async (req, res) => {
  try {
    const { email, password } = adminLoginSchema.parse(req.body);
    const { token, refreshToken, admin } = await adminAuthService.loginAdmin({ email, password, meta: cookie.requestMeta(req) });
    cookie.setRefreshCookie(res, refreshToken);
    return res.status(200).json({
      message: 'Admin login successful',
      token,
      expiresIn: ACCESS_EXPIRES_IN,
      admin: { id: admin.id, email: admin.email, name: admin.name, role: admin.role && admin.role.toUpperCase() },
    });
  } catch (error) {
    if (error instanceof z.ZodError) return sendError(res, 400, 'VALIDATION_ERROR', 'Validation error', error.errors);
    return failWith(res, error, 'Admin login error:');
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

module.exports = router;