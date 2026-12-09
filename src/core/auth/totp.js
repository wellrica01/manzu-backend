/**
 * TOTP (RFC 6238) over HMAC-SHA1, 6 digits, 30-second step, no dependencies.
 *
 * Only the dynamic-truncation step is our own code; the HMAC is node:crypto. It is checked
 * against the RFC 6238 Appendix B vectors in tests/totp.test.js. SHA-1 and 6 digits are the
 * parameters every authenticator app supports.
 *
 * verifyTotp accepts one step of drift either side (Doc 3 4.4) and refuses any step that is
 * not strictly newer than `lastStep`, so a code cannot be used twice. The caller must record
 * the returned step ATOMICALLY (see admin-mfa.core claimTotpStep): this module is pure.
 */

const crypto = require('crypto');

const STEP_SECONDS = 30;
const DIGITS = 6;
const SECRET_BYTES = 20; // 160 bits, the RFC 4226 recommendation
const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

function base32Encode(buffer) {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of buffer) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += ALPHABET[(value << (5 - bits)) & 31];
  return out;
}

function base32Decode(text) {
  const clean = String(text).toUpperCase().replace(/[\s=-]/g, '');
  if (!/^[A-Z2-7]+$/.test(clean)) throw new Error('Invalid base32');
  let bits = 0;
  let value = 0;
  const bytes = [];
  for (const character of clean) {
    value = (value << 5) | ALPHABET.indexOf(character);
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(bytes);
}

function generateSecret() {
  return base32Encode(crypto.randomBytes(SECRET_BYTES));
}

function hotp(secretBuffer, counter, digits = DIGITS) {
  const message = Buffer.alloc(8);
  message.writeBigUInt64BE(BigInt(counter));
  const hmac = crypto.createHmac('sha1', secretBuffer).update(message).digest();
  const offset = hmac[hmac.length - 1] & 0x0f;
  const binary = ((hmac[offset] & 0x7f) << 24) | (hmac[offset + 1] << 16) | (hmac[offset + 2] << 8) | hmac[offset + 3];
  return String(binary % 10 ** digits).padStart(digits, '0');
}

function stepAt(nowMs, stepSeconds = STEP_SECONDS) {
  return Math.floor(nowMs / 1000 / stepSeconds);
}

function normalizeCode(input) {
  const code = String(input === undefined || input === null ? '' : input).replace(/[\s-]/g, '');
  return /^\d{6}$/.test(code) ? code : null;
}

function safeEqual(a, b) {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

/**
 * @returns {{ ok: true, step: number } | { ok: false, reason: 'MALFORMED'|'INVALID'|'REPLAYED' }}
 */
function verifyTotp(secretBase32, input, { now = Date.now(), window = 1, lastStep = null } = {}) {
  const code = normalizeCode(input);
  if (!code) return { ok: false, reason: 'MALFORMED' };

  const secret = base32Decode(secretBase32);
  const current = stepAt(now);
  let matched = null;
  // Check every candidate step (no early exit) so timing does not reveal which one matched.
  for (let step = current - window; step <= current + window; step += 1) {
    if (safeEqual(hotp(secret, step), code) && (matched === null || step > matched)) matched = step;
  }
  if (matched === null) return { ok: false, reason: 'INVALID' };
  if (lastStep !== null && lastStep !== undefined && matched <= lastStep) return { ok: false, reason: 'REPLAYED' };
  return { ok: true, step: matched };
}

function buildOtpauthUri({ secret, account, issuer }) {
  const label = encodeURIComponent(issuer) + ':' + encodeURIComponent(account);
  const query = new URLSearchParams({ secret, issuer, algorithm: 'SHA1', digits: String(DIGITS), period: String(STEP_SECONDS) });
  return 'otpauth://totp/' + label + '?' + query.toString();
}

module.exports = { generateSecret, verifyTotp, buildOtpauthUri, base32Encode, base32Decode, hotp, stepAt, normalizeCode, STEP_SECONDS };
