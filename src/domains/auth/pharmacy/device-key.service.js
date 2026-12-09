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

/**
 * Register or rotate the public key for a device. The caller has:
 *   1. Called POST /auth/challenge to get a nonce.
 *   2. Signed that nonce with the device private key (Keystore / Keychain).
 *   3. Sent { publicKey (PEM SPKI), signature (base64), nonce }.
 *
 * Verify against the *submitted* publicKey — the caller is proving they
 * hold the private key for the key they're registering. A malicious
 * caller with a valid session cannot register a key they don't control.
 *
 * Overwrites any existing publicKey (rotation). The device row must exist
 * — registration is for devices the user has signed in on at least once.
 * If findDevice returns null, 404 — do not silently create a row that
 * the login/step-up verifiers would then treat as trusted.
 */
async function registerDeviceKey({ userId, deviceId, publicKey, signature, nonce }) {
  if (!userId || !deviceId || !publicKey || !signature || !nonce) {
    const err = new Error('Missing required fields');
    err.status = 400;
    err.code = 'VALIDATION_ERROR';
    throw err;
  }
  if (typeof publicKey !== 'string' || !publicKey.includes('BEGIN PUBLIC KEY')) {
    const err = new Error('publicKey must be PEM SPKI');
    err.status = 400;
    err.code = 'VALIDATION_ERROR';
    throw err;
  }

  const device = await prisma.userDevice.findUnique({
    where: { actorType_actorId_deviceId: { actorType: 'pharmacy_user', actorId: userId, deviceId } },
    select: { id: true, revokedAt: true },
  });
  if (!device) {
    const err = new Error('Device not registered for this user');
    err.status = 404;
    err.code = 'NOT_FOUND';
    throw err;
  }
  if (device.revokedAt) {
    const err = new Error('This device has been revoked');
    err.status = 403;
    err.code = 'DEVICE_DENIED';
    throw err;
  }

  // Throws STEP_UP_INVALID on bad signature; the challenge is consumed
  // regardless so a failed registration cannot be retried with the same
  // nonce.
  await verifyChallenge({ userId, deviceId, nonce, signature, publicKey });

  await prisma.userDevice.update({
    where: { id: device.id },
    data: { publicKey },
  });

  return { ok: true };
}


/**
 * Verify a signature against the caller's stored UserDevice.publicKey.
 * Used by login (C4) and step-up (C4) — the caller has a session (or is
 * mid-login) and a device row; the key is looked up by (userId, deviceId).
 *
 * Throws SIGNATURE_INVALID if no publicKey is registered for the device,
 * if the device is revoked, or if the signature doesn't verify. Throws
 * STEP_UP_INVALID if the challenge itself is expired/missing (so the
 * caller can distinguish "re-authenticate" from "no key on file").
 */
async function verifyDeviceSignature({ userId, deviceId, nonce, signature }) {
  if (!userId || !deviceId || !nonce || !signature) {
    const err = new Error('Missing required fields');
    err.status = 400;
    err.code = 'VALIDATION_ERROR';
    throw err;
  }
  const device = await prisma.userDevice.findUnique({
    where: { actorType_actorId_deviceId: { actorType: 'pharmacy_user', actorId: userId, deviceId } },
    select: { id: true, publicKey: true, revokedAt: true },
  });
  if (!device || device.revokedAt) {
    const err = new Error('Device not available');
    err.status = 403;
    err.code = 'SIGNATURE_INVALID';
    throw err;
  }
  if (!device.publicKey) {
    const err = new Error('No signing key registered for this device');
    err.status = 403;
    err.code = 'SIGNATURE_INVALID';
    throw err;
  }
  await verifyChallenge({ userId, deviceId, nonce, signature, publicKey: device.publicKey });
  return { ok: true };
}


/**
 * P-16 C5: nonce for device-bound LOGIN. The caller has no session yet, so this is
 * the unauthenticated twin of issueChallenge.
 *
 * Enumeration-safe: a real challenge is stored only when the user exists AND this
 * device has a non-revoked registered key. In every other case a decoy nonce with
 * the same shape is returned and nothing is stored, so the response does not reveal
 * whether the email exists, or whether a key is enrolled. A decoy can never verify.
 * Returns { nonce, expiresAt (Date) }.
 */
async function issueLoginChallenge({ userId, deviceId }) {
  if (!deviceId) {
    const err = new Error('X-Device-Id is required.');
    err.status = 400;
    err.code = 'VALIDATION_ERROR';
    throw err;
  }
  if (userId) {
    const device = await prisma.userDevice.findUnique({
      where: { actorType_actorId_deviceId: { actorType: 'pharmacy_user', actorId: userId, deviceId } },
      select: { publicKey: true, revokedAt: true },
    });
    if (device && device.publicKey && !device.revokedAt) {
      return issueChallenge({ userId, deviceId });
    }
  }
  return { nonce: newNonce(), expiresAt: new Date(Date.now() + CHALLENGE_TTL_MS) };
}


/**
 * Does this user's phone hold a usable signing key (registered, not revoked)?
 * Used by login to decide whether a PIN-only sign-in from this phone is acceptable.
 */
async function deviceHasActiveKey({ userId, deviceId }) {
  if (!userId || !deviceId) return false;
  const device = await prisma.userDevice.findUnique({
    where: { actorType_actorId_deviceId: { actorType: 'pharmacy_user', actorId: userId, deviceId } },
    select: { publicKey: true, revokedAt: true },
  });
  return Boolean(device && device.publicKey && !device.revokedAt);
}

/**
 * SEC_LOGIN_SIGNATURE: off (default) | log | enforce.
 * What to do with a login that carries NO signature, given whether the phone has an active key.
 *   'allow' - nothing to do (mode off, or the phone has no key, or a signature was sent)
 *   'log'   - record a security event and let the login continue
 *   'block' - refuse with 403 SIGNATURE_REQUIRED
 * Recovery when a phone can no longer sign (biometrics changed, key unusable): a manager or the
 * user revokes that device (Team devices / Your devices). A revoked key no longer counts here,
 * so PIN-only sign-in works again. Do not enforce before that path is understood by support.
 */
function loginSignatureDecision({ mode, hasSignature, hasActiveKey }) {
  const m = String(mode || 'off').toLowerCase();
  if (m !== 'log' && m !== 'enforce') return 'allow';
  if (hasSignature || !hasActiveKey) return 'allow';
  return m === 'enforce' ? 'block' : 'log';
}

module.exports = {
  deviceHasActiveKey,
  loginSignatureDecision,
  issueChallenge,
  issueLoginChallenge,
  verifyChallenge,
  registerDeviceKey,
  verifyDeviceSignature,
};