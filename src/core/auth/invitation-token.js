/**
 * ADMIN INVITATION TOKENS (Doc 3 4.1, 4.2)
 *
 * 256 random bits, base64url (43 characters). Only HMAC-SHA256(ADMIN_TOKEN_PEPPER,
 * "admin-invitation:" + token) is stored, so a leaked table cannot be replayed. The
 * domain prefix keeps this HMAC separate from the recovery codes that share the pepper.
 * The link carries the token in the URL fragment, which browsers never send to servers
 * or put in access logs; the page posts it in a request body.
 */

const crypto = require('crypto');

const DOMAIN = 'admin-invitation:';
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;

function getPepper() {
  const pepper = process.env.ADMIN_TOKEN_PEPPER;
  if (!pepper || pepper.length < 32) throw new Error('ADMIN_TOKEN_PEPPER missing or shorter than 32 characters');
  return pepper;
}

function generateToken() {
  return crypto.randomBytes(32).toString('base64url');
}

function looksLikeToken(value) {
  return typeof value === 'string' && TOKEN_PATTERN.test(value);
}

/** Returns null for anything that is not a well-formed token (never throws on bad input). */
function hashToken(token) {
  if (!looksLikeToken(token)) return null;
  return crypto.createHmac('sha256', getPepper()).update(DOMAIN + token).digest('hex');
}

function buildInvitationLink(baseUrl, token) {
  const base = String(baseUrl || '').trim().replace(/\/+$/, '');
  if (!/^https?:\/\//i.test(base)) throw new Error('ADMIN_APP_URL must start with http:// or https://');
  return base + '/accept#token=' + token;
}

module.exports = { generateToken, hashToken, looksLikeToken, buildInvitationLink };
