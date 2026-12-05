// src/domains/auth/pharmacy/device-key.service.js
//
// P-16 C2/C3: device-bound login and T3 step-up. The nonce issued by
// POST /auth/challenge is what the client signs with the device private
// key; the server verifies with UserDevice.publicKey, then marks the
// challenge used. See Doc 2 §5.6.

const crypto = require('crypto');
const prisma = require('../../../core/database/prisma');

const CHALLENGE_TTL_MS = 60 * 1000;
const NONCE_BYTES = 32;

function newNonce() {
  return crypto.randomBytes(NONCE_BYTES).toString('base64url');
}

/**
 * Issue a fresh 60-second challenge for (userId, deviceId). Invalidates any
 * prior open challenge for the same device so a second call is not
 * ambiguous — the last nonce wins, the old one is marked used (which the
 * partial unique index treats as not-open, freeing the slot).
 *
 * Returns { nonce, expiresAt } (Date). The caller returns expiresAt in ISO
 * form; we keep the Date so callers can do arithmetic.
 */
async function issueChallenge({ userId, deviceId }) {
  if (!userId || !deviceId) {
    const err = new Error('userId and deviceId are required');
    err.status = 400;
    err.code = 'VALIDATION_ERROR';
    throw err;
  }

  const now = new Date();
  const expiresAt = new Date(now.getTime() + CHALLENGE_TTL_MS);
  const nonce = newNonce();

  return prisma.$transaction(async (tx) => {
    // Invalidate any open challenge for this device. usedAt = now() makes
    // the partial unique index treat the row as not-open.
    await tx.authChallenge.updateMany({
      where: { userId, deviceId, usedAt: null },
      data: { usedAt: now },
    });
    await tx.authChallenge.create({
      data: { userId, deviceId, nonce, expiresAt },
    });
    return { nonce, expiresAt };
  });
}

/**
 * Consume a challenge and verify a signature against the given publicKey.
 * Throws STEP_UP_INVALID on any failure (missing, expired, used, bad sig).
 *
 * The caller decides which key to verify against:
 *   - Device key registration (C3): the publicKey being registered,
 *     self-signed by the caller's private key.
 *   - Login / T3 step-up (C4): the stored UserDevice.publicKey.
 *
 * Signature format: base64. Public key: PEM SPKI.
 */
async function verifyChallenge({ userId, deviceId, nonce, signature, publicKey }) {
  if (!userId || !deviceId || !nonce || !signature || !publicKey) {
    const err = new Error('Missing challenge fields');
    err.status = 400;
    err.code = 'VALIDATION_ERROR';
    throw err;
  }

  const row = await prisma.authChallenge.findFirst({
    where: { userId, deviceId, nonce, usedAt: null },
    orderBy: { createdAt: 'desc' },
  });
  if (!row) {
    const err = new Error('Challenge not found or already used');
    err.status = 403;
    err.code = 'STEP_UP_INVALID';
    throw err;
  }
  if (row.expiresAt.getTime() <= Date.now()) {
    await prisma.authChallenge.update({ where: { id: row.id }, data: { usedAt: new Date() } });
    const err = new Error('Challenge expired');
    err.status = 403;
    err.code = 'STEP_UP_INVALID';
    throw err;
  }

  let valid = false;
  try {
    const verifier = crypto.createVerify('SHA256');
    verifier.update(nonce);
    verifier.end();
    valid = verifier.verify(publicKey, signature, 'base64');
  } catch (_) {
    valid = false;
  }

  // Single-use: consume the row whether or not the signature verified.
  // A failed verification must not let a replay try again with the same
  // nonce. The client gets a fresh one from /auth/challenge.
  await prisma.authChallenge.update({ where: { id: row.id }, data: { usedAt: new Date() } });

  if (!valid) {
    const err = new Error('Signature did not verify');
    err.status = 403;
    err.code = 'STEP_UP_INVALID';
    throw err;
  }

  return { ok: true };
}

module.exports = {
  issueChallenge,
  verifyChallenge,
};