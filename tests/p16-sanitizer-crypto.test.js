const crypto = require('crypto');
const { sanitizeObject } = require('../src/middleware/sanitization');

describe('sanitizer leaves device-key crypto fields intact', () => {
  it('a real key + signature + nonce still verify after sanitizeObject', () => {
    const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const pem = publicKey.export({ type: 'spki', format: 'pem' });
    for (let i = 0; i < 50; i++) {
      const nonce = crypto.randomBytes(32).toString('base64url');
      const signature = crypto.sign('sha256', Buffer.from(nonce), privateKey).toString('base64');
      const body = sanitizeObject({ publicKey: pem, signature, nonce }, 'body');
      expect(body).toEqual({ publicKey: pem, signature, nonce });
      const v = crypto.createVerify('SHA256');
      v.update(body.nonce); v.end();
      expect(v.verify(body.publicKey, body.signature, 'base64')).toBe(true);
    }
  });

  it('still sanitizes a hostile value in those fields', () => {
    const body = sanitizeObject({ signature: '<script>alert(1)</script>'.padEnd(70, 'A') }, 'body');
    expect(body.signature).not.toContain('<script>');
  });
});