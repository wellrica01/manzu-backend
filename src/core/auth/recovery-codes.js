/**
 * ADMIN RECOVERY CODES (Doc 3 4.4, 4.7)
 *
 * Ten single-use codes, shown exactly once. Format XXXXX-XXXXX from a 32-character alphabet
 * of 31 characters with no 0/O/1/I/L (about 49.5 bits each, from crypto.randomInt). Stored as
 * HMAC-SHA256(ADMIN_TOKEN_PEPPER, "admin-recovery-code:" + code): the codes are random, so a
 * keyed fast hash is right here (bcrypt would only slow every login attempt), and a leaked
 * table is useless without the pepper. The prefix keeps this HMAC domain separate from the
 * invitation tokens (A-03c) that share the pepper.
 */

const crypto = require('crypto');

const ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; // 31 characters: no 0, O, 1, I or L
const CODE_CHARS = 10;
const DEFAULT_COUNT = 10;
const DOMAIN = 'admin-recovery-code:';

function getPepper() {
  const pepper = process.env.ADMIN_TOKEN_PEPPER;
  if (!pepper || pepper.length < 32) throw new Error('ADMIN_TOKEN_PEPPER missing or shorter than 32 characters');
  return pepper;
}

function generateOne() {
  let out = '';
  for (let i = 0; i < CODE_CHARS; i += 1) out += ALPHABET[crypto.randomInt(ALPHABET.length)];
  return out.slice(0, 5) + '-' + out.slice(5);
}

function generateRecoveryCodes(count = DEFAULT_COUNT) {
  const codes = new Set();
  while (codes.size < count) codes.add(generateOne());
  return [...codes];
}

/** Upper-cases and strips separators; returns null unless it has exactly 10 valid characters. */
function normalizeRecoveryCode(input) {
  const clean = String(input === undefined || input === null ? '' : input).toUpperCase().replace(/[\s-]/g, '');
  if (clean.length !== CODE_CHARS) return null;
  for (const character of clean) if (!ALPHABET.includes(character)) return null;
  return clean;
}

function looksLikeRecoveryCode(input) {
  return normalizeRecoveryCode(input) !== null;
}

function hashRecoveryCode(input) {
  const normalized = normalizeRecoveryCode(input);
  if (!normalized) return null;
  return crypto.createHmac('sha256', getPepper()).update(DOMAIN + normalized).digest('hex');
}

module.exports = { ALPHABET, DEFAULT_COUNT, generateRecoveryCodes, normalizeRecoveryCode, looksLikeRecoveryCode, hashRecoveryCode };
