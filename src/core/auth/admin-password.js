/**
 * ADMIN PASSWORD HASHING (Doc 3 4.3, A-03a)
 *
 * Version 1 (legacy):  bcrypt(password), any cost, no pepper.
 * Version 2 (current): bcrypt(hmac_sha256(ADMIN_PASSWORD_PEPPER, password), cost 12).
 *
 * The HMAC pre-hash removes bcrypt's 72-byte limit and makes a leaked AdminUser row
 * useless without the pepper. Version 1 rows verify once and are re-hashed at the next
 * successful login (needsUpgrade). Verification dispatches on the STORED version.
 *
 * Every branch costs about one bcrypt-12 compare, so timing does not reveal the version
 * or whether the account exists (the unknown-email path uses verifyDummy).
 */

const crypto = require('crypto');
const bcrypt = require('bcrypt');

const V2_COST = 12;
const CURRENT_VERSION = 2;
const MIN_PEPPER_LENGTH = 32;

// Computed once at load. Never matches any password a person can type.
const DUMMY_HASH_V2 = bcrypt.hashSync('dummy-admin-password-never-used', V2_COST);

function getPepper() {
  const pepper = process.env.ADMIN_PASSWORD_PEPPER;
  if (!pepper || pepper.length < MIN_PEPPER_LENGTH) {
    throw new Error('ADMIN_PASSWORD_PEPPER missing or shorter than ' + MIN_PEPPER_LENGTH + ' characters');
  }
  return pepper;
}

function prehash(password) {
  return crypto.createHmac('sha256', getPepper()).update(String(password)).digest('base64');
}

async function hashPassword(password) {
  return bcrypt.hash(prehash(password), V2_COST);
}

function normalizeVersion(version) {
  return version === undefined || version === null ? 1 : Number(version);
}

async function verifyPassword(password, hash, version) {
  const v = normalizeVersion(version);
  if (typeof hash !== 'string' || hash.length === 0) return verifyDummy(password);

  if (v === CURRENT_VERSION) return bcrypt.compare(prehash(password), hash);

  if (v === 1) {
    const real = await bcrypt.compare(String(password), hash);
    // Pad to v2 cost so a legacy row is not faster than a current one.
    await bcrypt.compare(String(password), DUMMY_HASH_V2);
    return real;
  }

  // Unknown version: behave like an unknown account.
  return verifyDummy(password);
}

/** Equal-time stand-in for an unknown email. Always false. */
async function verifyDummy(password) {
  await bcrypt.compare(String(password), DUMMY_HASH_V2);
  return false;
}

function needsUpgrade(version) {
  return normalizeVersion(version) < CURRENT_VERSION;
}

module.exports = {
  CURRENT_VERSION,
  V2_COST,
  DUMMY_HASH_V2,
  hashPassword,
  verifyPassword,
  verifyDummy,
  needsUpgrade,
};
