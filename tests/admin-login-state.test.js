const { createAdminLoginCore } = require('../src/domains/auth/admin/admin-login.core');
const lockout = require('../src/core/auth/lockout');

function setup(adminOverrides) {
  const admin = { id: 7, email: 'a@manzu.ng', role: 'SUPPORT', password: 'hash-ok', passwordHashVersion: 2, failedAttempts: 0, lockedUntil: null, disabledAt: null, activatedAt: new Date(), ...adminOverrides };
  const sessionCore = { startSession: jest.fn(async () => ({ token: 't', refreshToken: 'r' })), logout: jest.fn() };
  const core = createAdminLoginCore({
    repository: { findAdminByEmail: async () => admin, updateAdmin: jest.fn(async () => {}) },
    compare: async (plain, hash) => plain === 'right' && hash === 'hash-ok',
    dummyHash: 'dummy', lockout, sessionCore, audit: jest.fn(async () => {}),
    throttle: { hit: async () => ({ allowed: true, retryAfterMs: 0 }), reset: async () => {} },
  });
  return { core, sessionCore };
}

describe('account state at login (A-03c)', () => {
  test('an INVITED account (activatedAt null) cannot sign in even with the right password, and gets the generic refusal', async () => {
    const { core, sessionCore } = setup({ activatedAt: null });
    await expect(core.loginAdmin({ email: 'a@manzu.ng', password: 'right', meta: {} })).rejects.toMatchObject({ status: 401, code: 'INVALID_CREDENTIALS' });
    expect(sessionCore.startSession).not.toHaveBeenCalled();
  });

  test('an ACTIVE account still signs in', async () => {
    const { core } = setup({});
    await expect(core.loginAdmin({ email: 'a@manzu.ng', password: 'right', meta: {} })).resolves.toMatchObject({ token: 't' });
  });

  test('a disabled account is still refused identically', async () => {
    const { core } = setup({ disabledAt: new Date() });
    await expect(core.loginAdmin({ email: 'a@manzu.ng', password: 'right', meta: {} })).rejects.toMatchObject({ code: 'INVALID_CREDENTIALS' });
  });
});
