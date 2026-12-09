process.env.ADMIN_PASSWORD_PEPPER = 'test-admin-pepper-0123456789abcdef-0123456789';

const bcrypt = require('bcrypt');
const adminPassword = require('../src/core/auth/admin-password');

describe('admin password hashing (A-03a)', () => {
  test('hashPassword writes version 2: bcrypt cost 12 over the peppered pre-hash, not the raw password', async () => {
    const hash = await adminPassword.hashPassword('correct horse battery staple');
    expect(bcrypt.getRounds(hash)).toBe(12);
    expect(await bcrypt.compare('correct horse battery staple', hash)).toBe(false);
    expect(await adminPassword.verifyPassword('correct horse battery staple', hash, 2)).toBe(true);
    expect(await adminPassword.verifyPassword('correct horse battery stapl', hash, 2)).toBe(false);
  });

  test('a version 1 (legacy, unpeppered) hash still verifies, and is flagged for upgrade', async () => {
    const legacy = await bcrypt.hash('old-style-password', 10);
    expect(await adminPassword.verifyPassword('old-style-password', legacy, 1)).toBe(true);
    expect(await adminPassword.verifyPassword('nope', legacy, 1)).toBe(false);
    expect(adminPassword.needsUpgrade(1)).toBe(true);
    expect(adminPassword.needsUpgrade(undefined)).toBe(true);
    expect(adminPassword.needsUpgrade(null)).toBe(true);
    expect(adminPassword.needsUpgrade(2)).toBe(false);
  });

  test('a missing version is treated as legacy (rows created before sec-09)', async () => {
    const legacy = await bcrypt.hash('old-style-password', 10);
    expect(await adminPassword.verifyPassword('old-style-password', legacy, undefined)).toBe(true);
  });

  test('a v1 hash is never accepted as v2 and vice versa', async () => {
    const legacy = await bcrypt.hash('same-password-123', 10);
    const current = await adminPassword.hashPassword('same-password-123');
    expect(await adminPassword.verifyPassword('same-password-123', legacy, 2)).toBe(false);
    expect(await adminPassword.verifyPassword('same-password-123', current, 1)).toBe(false);
  });

  test('the 72-byte bcrypt limit no longer applies: two long passwords differing after byte 72 do not collide', async () => {
    const base = 'a'.repeat(80);
    const hash = await adminPassword.hashPassword(base + 'X');
    expect(await adminPassword.verifyPassword(base + 'X', hash, 2)).toBe(true);
    expect(await adminPassword.verifyPassword(base + 'Y', hash, 2)).toBe(false);
  });

  test('unknown version, empty hash and the dummy path all return false', async () => {
    const hash = await adminPassword.hashPassword('whatever-password-1');
    expect(await adminPassword.verifyPassword('whatever-password-1', hash, 9)).toBe(false);
    expect(await adminPassword.verifyPassword('x', '', 2)).toBe(false);
    expect(await adminPassword.verifyPassword('x', undefined, 2)).toBe(false);
    expect(await adminPassword.verifyDummy('anything')).toBe(false);
  });

  test('the pepper changes the hash: a different pepper cannot verify', async () => {
    const hash = await adminPassword.hashPassword('pepper-bound-password');
    process.env.ADMIN_PASSWORD_PEPPER = 'a-completely-different-pepper-0123456789-abcdef';
    try {
      expect(await adminPassword.verifyPassword('pepper-bound-password', hash, 2)).toBe(false);
    } finally {
      process.env.ADMIN_PASSWORD_PEPPER = 'test-admin-pepper-0123456789abcdef-0123456789';
    }
  });

  test('a missing or short pepper refuses to hash (never silently falls back to an unpeppered hash)', async () => {
    const saved = process.env.ADMIN_PASSWORD_PEPPER;
    try {
      delete process.env.ADMIN_PASSWORD_PEPPER;
      await expect(adminPassword.hashPassword('anything-at-all-1')).rejects.toThrow(/ADMIN_PASSWORD_PEPPER/);
      process.env.ADMIN_PASSWORD_PEPPER = 'too-short';
      await expect(adminPassword.hashPassword('anything-at-all-1')).rejects.toThrow(/ADMIN_PASSWORD_PEPPER/);
    } finally {
      process.env.ADMIN_PASSWORD_PEPPER = saved;
    }
  });

  test('without a pepper the legacy and dummy paths still work, so unknown-email login does not 500', async () => {
    const saved = process.env.ADMIN_PASSWORD_PEPPER;
    const legacy = await bcrypt.hash('legacy-pass-word', 10);
    try {
      delete process.env.ADMIN_PASSWORD_PEPPER;
      expect(await adminPassword.verifyPassword('legacy-pass-word', legacy, 1)).toBe(true);
      expect(await adminPassword.verifyDummy('x')).toBe(false);
    } finally {
      process.env.ADMIN_PASSWORD_PEPPER = saved;
    }
  });
});
