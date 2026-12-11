/**
 * ADMIN MFA CHALLENGE TOKEN (Doc 3 4.4 step 4)
 *
 * Issued after a correct password, BEFORE any session exists. Five minutes, one purpose
 * ("mfa_pending"), signed with the step-up secret and its own audience, so nothing else in
 * the API (which verifies the admin secret and audience) accepts it, and it cannot stand in
 * for an access or step-up token. It carries the admin's tokenVersion: a password change,
 * disable or MFA reset in the meantime kills any challenge already in flight.
 */

const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const { getSecretFor } = require('../../../utils/env-validator');

const TTL_SECONDS = 5 * 60;
const ISSUER = 'manzu';
const AUDIENCE = 'admin-mfa-pending';
const PURPOSE = 'mfa_pending';

function challengeError() {
  const error = new Error('Your sign-in expired. Please start again.');
  error.status = 401;
  error.code = 'MFA_CHALLENGE_INVALID';
  return error;
}

function signChallenge({ adminId, tokenVersion }) {
  return jwt.sign(
    { adminId, tv: Number(tokenVersion || 0), purpose: PURPOSE, jti: crypto.randomUUID() },
    getSecretFor('stepup'),
    { algorithm: 'HS256', expiresIn: TTL_SECONDS, issuer: ISSUER, audience: AUDIENCE }
  );
}

function verifyChallenge(token) {
  try {
    const decoded = jwt.verify(String(token || ''), getSecretFor('stepup'), { algorithms: ['HS256'], issuer: ISSUER, audience: AUDIENCE });
    if (decoded.purpose !== PURPOSE || !decoded.adminId) throw challengeError();
    return decoded;
  } catch (_) {
    throw challengeError();
  }
}

module.exports = { signChallenge, verifyChallenge, TTL_SECONDS };
