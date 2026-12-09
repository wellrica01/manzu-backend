/**
 * FIELD ENCRYPTION (Doc 1 F9, first used by A-03b for TOTP secrets)
 *
 * AES-256-GCM with a random 96-bit IV per value and the caller's context bound in as
 * additional authenticated data (AAD), e.g. "AdminUser:7:mfaSecret". A ciphertext copied
 * to another row, or another column, fails authentication instead of decrypting.
 *
 * Envelope:  v1.<keyId>.<iv>.<tag>.<ciphertext>   (base64url parts)
 *
 * Keys:      FIELD_ENC_KEY            current key: 32 random bytes, base64 or 64 hex chars
 *            FIELD_ENC_KEY_PREVIOUS   optional, comma-separated older keys that may still decrypt
 *
 * Rotation:  put the new key in FIELD_ENC_KEY and the old one in FIELD_ENC_KEY_PREVIOUS;
 *            new writes use the new key, old values still read. Re-encrypt, then drop the old key.
 *
 * Errors never include plaintext, keys or ciphertext.
 */

const crypto = require('crypto');

const VERSION = 'v1';
const KEY_BYTES = 32;
const IV_BYTES = 12;

class FieldCryptoError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'FieldCryptoError';
    this.code = code;
  }
}

function parseKey(raw) {
  const value = String(raw || '').trim();
  if (/^[0-9a-fA-F]{64}$/.test(value)) return Buffer.from(value, 'hex');
  const buffer = Buffer.from(value, 'base64');
  if (buffer.length === KEY_BYTES && /^[A-Za-z0-9+/_-]+={0,2}$/.test(value)) return buffer;
  throw new FieldCryptoError('FIELD_KEY_INVALID', 'Field encryption key must be 32 bytes (base64 or 64 hex characters).');
}

function keyIdOf(key) {
  return crypto.createHash('sha256').update(key).digest('hex').slice(0, 8);
}

const b64 = (buffer) => buffer.toString('base64url');
const unb64 = (text) => Buffer.from(text, 'base64url');

let cache = { signature: null, ring: null };

function loadKeyring(env = process.env) {
  const signature = (env.FIELD_ENC_KEY || '') + '|' + (env.FIELD_ENC_KEY_PREVIOUS || '');
  if (cache.signature === signature && cache.ring) return cache.ring;

  if (!env.FIELD_ENC_KEY) throw new FieldCryptoError('FIELD_KEY_MISSING', 'FIELD_ENC_KEY is not set.');
  const current = parseKey(env.FIELD_ENC_KEY);
  const byId = new Map([[keyIdOf(current), current]]);
  for (const raw of String(env.FIELD_ENC_KEY_PREVIOUS || '').split(',').map((s) => s.trim()).filter(Boolean)) {
    const key = parseKey(raw);
    byId.set(keyIdOf(key), key);
  }
  const ring = { current, currentId: keyIdOf(current), byId };
  cache = { signature, ring };
  return ring;
}

function encrypt(plaintext, aad) {
  if (typeof plaintext !== 'string') throw new FieldCryptoError('FIELD_INPUT_INVALID', 'Only strings can be encrypted.');
  if (!aad) throw new FieldCryptoError('FIELD_AAD_REQUIRED', 'An encryption context (aad) is required.');
  const ring = loadKeyring();
  const iv = crypto.randomBytes(IV_BYTES);
  const cipher = crypto.createCipheriv('aes-256-gcm', ring.current, iv);
  cipher.setAAD(Buffer.from(String(aad), 'utf8'));
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  return [VERSION, ring.currentId, b64(iv), b64(cipher.getAuthTag()), b64(ciphertext)].join('.');
}

function decrypt(envelope, aad) {
  const fail = () => new FieldCryptoError('FIELD_DECRYPT_FAILED', 'Could not decrypt the stored value.');
  if (typeof envelope !== 'string' || !aad) throw fail();
  const parts = envelope.split('.');
  if (parts.length !== 5 || parts[0] !== VERSION) throw fail();

  let key;
  try {
    key = loadKeyring().byId.get(parts[1]);
  } catch (error) {
    if (error instanceof FieldCryptoError) throw error;
    throw fail();
  }
  if (!key) throw fail();

  try {
    const iv = unb64(parts[2]);
    const tag = unb64(parts[3]);
    if (iv.length !== IV_BYTES || tag.length !== 16) throw fail();
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAAD(Buffer.from(String(aad), 'utf8'));
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(unb64(parts[4])), decipher.final()]).toString('utf8');
  } catch (_) {
    throw fail();
  }
}

/** True when the stored value was written with a key that is no longer the current one. */
function needsReencrypt(envelope) {
  try {
    const parts = String(envelope).split('.');
    return parts[0] === VERSION && parts[1] !== loadKeyring().currentId;
  } catch (_) {
    return false;
  }
}

function resetKeyringCache() {
  cache = { signature: null, ring: null };
}

module.exports = { encrypt, decrypt, needsReencrypt, parseKey, FieldCryptoError, resetKeyringCache };
