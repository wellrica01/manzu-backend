process.env.ADMIN_TOKEN_PEPPER = 'test-token-pepper-0123456789abcdef-0123456789';
const recovery = require('../src/core/auth/recovery-codes');
const { scrubSecrets } = require('../src/core/audit/redact');

describe('admin recovery codes (A-03b)', () => {
  test('generates ten distinct codes in XXXXX-XXXXX format from the unambiguous alphabet', () => {
    const codes = recovery.generateRecoveryCodes();
    expect(codes).toHaveLength(10);
    expect(new Set(codes).size).toBe(10);
    for (const code of codes) {
      expect(code).toMatch(/^[A-Z2-9]{5}-[A-Z2-9]{5}$/);
      expect(code).not.toMatch(/[01OIL]/);
    }
  });

  test('normalisation tolerates case, spaces and a missing hyphen, and rejects anything else', () => {
    const code = recovery.generateRecoveryCodes(1)[0];
    expect(recovery.normalizeRecoveryCode(code.toLowerCase())).toBe(code.replace('-', ''));
    expect(recovery.normalizeRecoveryCode(' ' + code.replace('-', ' ') + ' ')).toBe(code.replace('-', ''));
    for (const bad of [undefined, null, '', '123456', 'ABCDE-FGHI', 'ABCDE-FGHIJK', 'ABCDE-FGHI0', 'ABCDE-FGHIL']) {
      expect(recovery.normalizeRecoveryCode(bad)).toBeNull();
    }
    expect(recovery.looksLikeRecoveryCode('123456')).toBe(false);
    expect(recovery.looksLikeRecoveryCode(code)).toBe(true);
  });

  test('the hash is stable, ignores formatting, differs per code, and never contains the code', () => {
    const [a, b] = recovery.generateRecoveryCodes(2);
    const hash = recovery.hashRecoveryCode(a);
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect(recovery.hashRecoveryCode(a.toLowerCase().replace('-', ' '))).toBe(hash);
    expect(recovery.hashRecoveryCode(b)).not.toBe(hash);
    expect(hash).not.toContain(a.replace('-', '').toLowerCase());
    expect(recovery.hashRecoveryCode('nonsense')).toBeNull();
  });

  test('the hash depends on the pepper, and a missing pepper refuses to hash', () => {
    const code = recovery.generateRecoveryCodes(1)[0];
    const hash = recovery.hashRecoveryCode(code);
    const saved = process.env.ADMIN_TOKEN_PEPPER;
    try {
      process.env.ADMIN_TOKEN_PEPPER = 'another-pepper-0123456789abcdef-0123456789-xx';
      expect(recovery.hashRecoveryCode(code)).not.toBe(hash);
      delete process.env.ADMIN_TOKEN_PEPPER;
      expect(() => recovery.hashRecoveryCode(code)).toThrow(/ADMIN_TOKEN_PEPPER/);
    } finally {
      process.env.ADMIN_TOKEN_PEPPER = saved;
    }
  });

  test('audit redaction drops recovery codes and code hashes at any depth', () => {
    const cleaned = scrubSecrets({ recoveryCodes: ['AAAAA-BBBBB'], nested: { codeHash: 'abc', recoveryCode: 'x', otp: '123456', keep: 1 } }, 0);
    expect(JSON.stringify(cleaned)).not.toMatch(/AAAAA|abc|123456/);
    expect(cleaned.nested.keep).toBe(1);
  });
});
