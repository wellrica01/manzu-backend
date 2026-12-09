/**
 * ADMIN REFRESH COOKIE + REQUEST META (A-02)
 *
 * The refresh token lives only in an HttpOnly cookie scoped to /api/admin/auth, so page
 * scripts never see it and it is sent nowhere else. SameSite=Strict keeps it off cross-site
 * requests. Secure is on in production (or when ADMIN_COOKIE_SECURE=true).
 *
 * No cookie-parser dependency: one cookie is read by hand.
 */

const COOKIE_NAME = 'manzu_admin_rt';
const COOKIE_PATH = '/api/admin/auth';

function secureFlag() {
  return process.env.NODE_ENV === 'production' || process.env.ADMIN_COOKIE_SECURE === 'true';
}

function serialize(value, maxAgeSeconds) {
  const parts = [
    COOKIE_NAME + '=' + encodeURIComponent(value),
    'Path=' + COOKIE_PATH,
    'HttpOnly',
    'SameSite=Strict',
    'Max-Age=' + Math.max(0, Math.floor(maxAgeSeconds)),
  ];
  if (maxAgeSeconds <= 0) parts.push('Expires=Thu, 01 Jan 1970 00:00:00 GMT');
  if (secureFlag()) parts.push('Secure');
  return parts.join('; ');
}

function setRefreshCookie(res, refreshToken, maxAgeMs = 8 * 60 * 60 * 1000) {
  res.append('Set-Cookie', serialize(refreshToken, maxAgeMs / 1000));
}

function clearRefreshCookie(res) {
  res.append('Set-Cookie', serialize('', 0));
}

function readRefreshCookie(req) {
  const header = req && req.headers && req.headers.cookie;
  if (!header || typeof header !== 'string') return null;
  for (const part of header.split(';')) {
    const index = part.indexOf('=');
    if (index === -1) continue;
    if (part.slice(0, index).trim() !== COOKIE_NAME) continue;
    try {
      const value = decodeURIComponent(part.slice(index + 1).trim());
      return value || null;
    } catch (_) {
      return null;
    }
  }
  return null;
}

/** Device and network facts recorded against a session (the admin device list). */
function requestMeta(req) {
  const ua = String(req.headers['user-agent'] || '').slice(0, 200);
  const deviceId = req.headers['x-device-id'] ? String(req.headers['x-device-id']).slice(0, 64) : null;
  return { deviceInfo: ua || 'Unknown device', deviceId, ip: req.ip || null };
}

module.exports = { COOKIE_NAME, COOKIE_PATH, setRefreshCookie, clearRefreshCookie, readRefreshCookie, requestMeta };