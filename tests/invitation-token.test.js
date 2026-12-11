process.env.ADMIN_TOKEN_PEPPER = 'test-token-pepper-0123456789abcdef-0123456789';
const tokens = require('../src/core/auth/invitation-token');
const recovery = require('../src/core/auth/recovery-codes');

describe('invitation tokens (A-03c)', () => {
  test('256 random bits, 43 url-safe characters, never repeated', () => {
    const a = tokens.generateToken();
    expect(a).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(a).not.toBe(tokens.generateToken());
    expect(tokens.looksLikeToken(a)).toBe(true);
  });

  test('the hash is a stable 64-hex HMAC that never contains the token', () => {
    const token = tokens.generateToken();
    const hash = tokens.hashToken(token);
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect(tokens.hashToken(token)).toBe(hash);
    expect(hash).not.toContain(token);
    expect(tokens.hashToken(tokens.generateToken())).not.toBe(hash);
  });

  test('malformed input hashes to null instead of throwing', () => {
    for (const bad of [undefined, null, '', 'abc', 'x'.repeat(42), 'x'.repeat(44), 'x'.repeat(42) + '!', 12345, {}]) {
      expect(tokens.hashToken(bad)).toBeNull();
    }
  });

  test('the pepper matters, and a missing pepper refuses to hash', () => {
    const token = tokens.generateToken();
    const hash = tokens.hashToken(token);
    const saved = process.env.ADMIN_TOKEN_PEPPER;
    try {
      process.env.ADMIN_TOKEN_PEPPER = 'another-pepper-0123456789abcdef-0123456789-xx';
      expect(tokens.hashToken(token)).not.toBe(hash);
      delete process.env.ADMIN_TOKEN_PEPPER;
      expect(() => tokens.hashToken(token)).toThrow(/ADMIN_TOKEN_PEPPER/);
    } finally { process.env.ADMIN_TOKEN_PEPPER = saved; }
  });

  test('domain separation: an invitation hash can never equal a recovery-code hash of the same text', () => {
    const crypto = require('crypto');
    const token = tokens.generateToken();
    const asRecovery = crypto.createHmac('sha256', process.env.ADMIN_TOKEN_PEPPER).update('admin-recovery-code:' + token).digest('hex');
    expect(tokens.hashToken(token)).not.toBe(asRecovery);
    expect(recovery.hashRecoveryCode(token)).toBeNull();
  });

  test('the link carries the token in the fragment, never the path or query', () => {
    const link = tokens.buildInvitationLink('https://admin.manzu.ng/', 'T'.repeat(43));
    expect(link).toBe('https://admin.manzu.ng/accept#token=' + 'T'.repeat(43));
    const url = new URL(link);
    expect(url.search).toBe('');
    expect(url.pathname).toBe('/accept');
    expect(() => tokens.buildInvitationLink('admin.manzu.ng', 'x')).toThrow(/http/);
    expect(() => tokens.buildInvitationLink('', 'x')).toThrow(/http/);
  });
});
