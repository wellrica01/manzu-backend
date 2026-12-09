const crypto = require('crypto');
const KEY_A = crypto.randomBytes(32).toString('base64');
const KEY_B = crypto.randomBytes(32).toString('hex');
process.env.FIELD_ENC_KEY = KEY_A;
delete process.env.FIELD_ENC_KEY_PREVIOUS;

const fc = require('../src/core/crypto/field-crypto');
const AAD = 'AdminUser:7:mfaSecret';

beforeEach(() => {
  process.env.FIELD_ENC_KEY = KEY_A;
  delete process.env.FIELD_ENC_KEY_PREVIOUS;
  fc.resetKeyringCache();
});

describe('field encryption (A-03b)', () => {
  test('round-trips, and the envelope never contains the plaintext', () => {
    const envelope = fc.encrypt('JBSWY3DPEHPK3PXP', AAD);
    expect(envelope.split('.')).toHaveLength(5);
    expect(envelope.startsWith('v1.')).toBe(true);
    expect(envelope).not.toContain('JBSWY3DPEHPK3PXP');
    expect(fc.decrypt(envelope, AAD)).toBe('JBSWY3DPEHPK3PXP');
  });

  test('every encryption uses a fresh IV, so equal plaintexts give different envelopes', () => {
    expect(fc.encrypt('same', AAD)).not.toBe(fc.encrypt('same', AAD));
  });

  test('the context is bound in: another row or column cannot decrypt it', () => {
    const envelope = fc.encrypt('secret', AAD);
    expect(() => fc.decrypt(envelope, 'AdminUser:8:mfaSecret')).toThrow(/Could not decrypt/);
    expect(() => fc.decrypt(envelope, 'AdminUser:7:other')).toThrow(/Could not decrypt/);
  });

  test('any tampering fails authentication', () => {
    const parts = fc.encrypt('secret', AAD).split('.');
    for (const index of [2, 3, 4]) {
      const copy = [...parts];
      const bytes = Buffer.from(copy[index], 'base64url');
      bytes[0] ^= 1;
      copy[index] = bytes.toString('base64url');
      expect(() => fc.decrypt(copy.join('.'), AAD)).toThrow(/Could not decrypt/);
    }
  });

  test('malformed input fails with the same generic error', () => {
    for (const bad of [undefined, null, '', 'v1.a.b', 'v2.a.b.c.d', 'not an envelope', 42]) {
      expect(() => fc.decrypt(bad, AAD)).toThrow(/Could not decrypt/);
    }
    expect(() => fc.decrypt(fc.encrypt('x', AAD), '')).toThrow(/Could not decrypt/);
  });

  test('refuses to encrypt without a context or with a non-string', () => {
    expect(() => fc.encrypt('x', '')).toThrow(/context/);
    expect(() => fc.encrypt(123, AAD)).toThrow(/strings/);
  });

  test('key rotation: old values still read with the old key in FIELD_ENC_KEY_PREVIOUS, new writes use the new key', () => {
    const old = fc.encrypt('secret', AAD);
    expect(fc.needsReencrypt(old)).toBe(false);

    process.env.FIELD_ENC_KEY = KEY_B;
    process.env.FIELD_ENC_KEY_PREVIOUS = KEY_A;
    expect(fc.decrypt(old, AAD)).toBe('secret');
    expect(fc.needsReencrypt(old)).toBe(true);

    const fresh = fc.encrypt('secret', AAD);
    expect(fresh.split('.')[1]).not.toBe(old.split('.')[1]);
    expect(fc.needsReencrypt(fresh)).toBe(false);

    delete process.env.FIELD_ENC_KEY_PREVIOUS;
    expect(() => fc.decrypt(old, AAD)).toThrow(/Could not decrypt/);
  });

  test('a missing or malformed key is a clear configuration error, never a silent fallback', () => {
    delete process.env.FIELD_ENC_KEY;
    expect(() => fc.encrypt('x', AAD)).toThrow(/FIELD_ENC_KEY is not set/);
    process.env.FIELD_ENC_KEY = 'short';
    expect(() => fc.encrypt('x', AAD)).toThrow(/32 bytes/);
    expect(() => fc.parseKey(crypto.randomBytes(16).toString('base64'))).toThrow(/32 bytes/);
    expect(fc.parseKey(KEY_B)).toHaveLength(32);
  });
});
