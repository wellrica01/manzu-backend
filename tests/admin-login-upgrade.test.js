const { createAdminLoginCore } = require('../src/domains/auth/admin/admin-login.core');
const lockout = require('../src/core/auth/lockout');

function setup({ version = 1, rehash } = {}) {
  const admin = { id: 7, email: 'owner@manzu.ng', name: 'Owner', role: 'SUPER_ADMIN', password: 'hash-ok', passwordHashVersion: version, failedAttempts: 0, lockedUntil: null, disabledAt: null, activatedAt: new Date('2025-07-21') };
  const repository = { findAdminByEmail: jest.fn(async () => admin), updateAdmin: jest.fn(async () => {}) };
  const compare = jest.fn(async (plain, hash) => plain === 'right-password' && hash === 'hash-ok');
  const upgrade = {
    needs: jest.fn((v) => Number(v) < 2),
    rehash: rehash || jest.fn(async (plain) => ({ password: 'new-hash-for-' + plain, passwordHashVersion: 2 })),
  };
  const core = createAdminLoginCore({
    repository, compare, dummyHash: 'dummy', lockout, upgrade,
    throttle: { hit: jest.fn(async () => ({ allowed: true, retryAfterMs: 0 })), reset: jest.fn(async () => {}) },
    sessionCore: { startSession: jest.fn(async () => ({ token: 't', refreshToken: 'r' })), logout: jest.fn(async () => {}) },
    audit: jest.fn(async () => {}),
  });
  return { core, repository, compare, upgrade };
}
const input = { email: 'owner@manzu.ng', password: 'right-password', meta: { ip: '1.1.1.1' } };

describe('login re-hashes legacy password hashes (A-03a)', () => {
  test('passes the stored version to compare', async () => {
    const { core, compare } = setup({ version: 1 });
    await core.loginAdmin(input);
    expect(compare).toHaveBeenCalledWith('right-password', 'hash-ok', 1);
  });

  test('a v1 hash is upgraded in the same update that stamps the login', async () => {
    const { core, repository, upgrade } = setup({ version: 1 });
    await core.loginAdmin(input);
    expect(upgrade.rehash).toHaveBeenCalledWith('right-password');
    expect(repository.updateAdmin).toHaveBeenCalledWith(7, expect.objectContaining({ password: 'new-hash-for-right-password', passwordHashVersion: 2, failedAttempts: 0 }));
  });

  test('a current (v2) hash is left alone', async () => {
    const { core, repository, upgrade } = setup({ version: 2 });
    await core.loginAdmin(input);
    expect(upgrade.rehash).not.toHaveBeenCalled();
    expect(repository.updateAdmin.mock.calls[0][1]).not.toHaveProperty('password');
  });

  test('a failing re-hash (for example a missing pepper) never fails an authenticated login', async () => {
    const { core, repository } = setup({ version: 1, rehash: jest.fn(async () => { throw new Error('ADMIN_PASSWORD_PEPPER missing'); }) });
    const spy = jest.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await expect(core.loginAdmin(input)).resolves.toMatchObject({ token: 't' });
    } finally { spy.mockRestore(); }
    expect(repository.updateAdmin.mock.calls[0][1]).not.toHaveProperty('password');
  });

  test('a wrong password never re-hashes anything', async () => {
    const { core, upgrade } = setup({ version: 1 });
    await expect(core.loginAdmin({ ...input, password: 'wrong' })).rejects.toMatchObject({ code: 'INVALID_CREDENTIALS' });
    expect(upgrade.rehash).not.toHaveBeenCalled();
  });
});
