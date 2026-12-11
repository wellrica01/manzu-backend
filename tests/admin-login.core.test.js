const { createAdminLoginCore } = require('../src/domains/auth/admin/admin-login.core');
const lockout = require('../src/core/auth/lockout');

function setup(overrides = {}) {
  const admin = { id: 7, email: 'owner@manzu.ng', name: 'Owner', role: 'SUPER_ADMIN', password: 'hash-ok', failedAttempts: 0, lockedUntil: null, disabledAt: null, activatedAt: new Date('2025-07-21'), ...(overrides.admin || {}) };
  const repository = {
    findAdminByEmail: jest.fn(async (email) => (overrides.noAdmin || email !== 'owner@manzu.ng' ? null : admin)),
    updateAdmin: jest.fn(async () => {}),
  };
  const compare = jest.fn(async (plain, hash) => plain === 'right-password' && hash === 'hash-ok');
  const throttle = { hit: jest.fn(async () => ({ allowed: true, retryAfterMs: 0 })), reset: jest.fn(async () => {}) };
  const sessionCore = {
    startSession: jest.fn(async () => ({ token: 'access', refreshToken: 'refresh' })),
    logout: jest.fn(async () => {}),
  };
  const audit = jest.fn(async () => {});
  const notify = jest.fn();
  const core = createAdminLoginCore({ repository, compare, dummyHash: 'dummy-hash', throttle, lockout, sessionCore, audit, notify });
  return { admin, repository, compare, throttle, sessionCore, audit, notify, core };
}

const meta = { ip: '1.2.3.4', deviceInfo: 'Chrome', deviceId: 'dev-1' };
const good = { email: 'Owner@Manzu.ng', password: 'right-password', meta };
const bad = { email: 'owner@manzu.ng', password: 'wrong', meta };

describe('success path', () => {
  test('returns tokens, resets counters, stamps lastLoginAt, audits, starts a session with device facts', async () => {
    const { core, repository, throttle, sessionCore, audit, admin } = setup({ admin: { failedAttempts: 3 } });
    const result = await core.loginAdmin(good);
    expect(result).toMatchObject({ token: 'access', refreshToken: 'refresh', admin: { id: 7 } });
    expect(repository.updateAdmin).toHaveBeenCalledWith(7, expect.objectContaining({ failedAttempts: 0, lockedUntil: null, lastLoginAt: expect.any(Date) }));
    expect(throttle.reset).toHaveBeenCalledTimes(2);
    expect(sessionCore.startSession).toHaveBeenCalledWith(admin, 'Chrome', { deviceId: 'dev-1', ip: '1.2.3.4' });
    expect(audit).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'ADMIN_LOGIN', entityId: 7, visibility: 'admin' }),
      expect.objectContaining({ type: 'admin', id: 7 })
    );
  });

  test('fail-closed: if the audit write fails the session is revoked and login fails', async () => {
    const { core, audit, sessionCore } = setup();
    audit.mockRejectedValueOnce(new Error('audit down'));
    await expect(core.loginAdmin(good)).rejects.toThrow('audit down');
    expect(sessionCore.logout).toHaveBeenCalledWith('refresh');
  });
});

describe('equal-time and indistinguishable failures', () => {
  test('unknown email still runs one compare (against the dummy hash) and returns INVALID_CREDENTIALS', async () => {
    const { core, compare, sessionCore } = setup({ noAdmin: true });
    await expect(core.loginAdmin({ email: 'nobody@x.ng', password: 'x', meta })).rejects.toMatchObject({ status: 401, code: 'INVALID_CREDENTIALS' });
    expect(compare).toHaveBeenCalledTimes(1);
    expect(compare).toHaveBeenCalledWith('x', 'dummy-hash');
    expect(sessionCore.startSession).not.toHaveBeenCalled();
  });

  test('wrong password and disabled admin return the identical error', async () => {
    const wrong = setup();
    const disabled = setup({ admin: { disabledAt: new Date() } });
    const a = await wrong.core.loginAdmin(bad).catch((e) => e);
    const b = await disabled.core.loginAdmin(good).catch((e) => e);
    expect([a.status, a.code, a.message]).toEqual([b.status, b.code, b.message]);
    expect(disabled.sessionCore.startSession).not.toHaveBeenCalled();
  });
});

describe('lockout (Doc 3 4.4)', () => {
  test('the fifth failure locks for 15 minutes', async () => {
    const { core, repository } = setup({ admin: { failedAttempts: 4 } });
    await core.loginAdmin(bad).catch(() => {});
    const data = repository.updateAdmin.mock.calls[0][1];
    expect(data.failedAttempts).toBe(5);
    expect(data.lockedUntil.getTime() - Date.now()).toBeGreaterThan(14 * 60 * 1000);
    expect(data.lockedUntil.getTime() - Date.now()).toBeLessThanOrEqual(15 * 60 * 1000);
  });

  test('the tenth failure locks until unlocked and raises a critical alert', async () => {
    const { core, repository, notify } = setup({ admin: { failedAttempts: 9 } });
    await core.loginAdmin(bad).catch(() => {});
    expect(repository.updateAdmin.mock.calls[0][1].lockedUntil).toBe(lockout.INDEFINITE);
    expect(notify).toHaveBeenCalledWith(expect.objectContaining({ action: 'admin.account.locked', severity: 'critical', entityId: 7 }));
  });

  test('a locked admin gets ACCOUNT_LOCKED even with the right password, and does not count another failure', async () => {
    const { core, repository } = setup({ admin: { lockedUntil: new Date(Date.now() + 10 * 60 * 1000) } });
    await expect(core.loginAdmin(good)).rejects.toMatchObject({ status: 403, code: 'ACCOUNT_LOCKED' });
    expect(repository.updateAdmin).not.toHaveBeenCalled();
  });

  test('an indefinite lock reports no misleading retry time', async () => {
    const { core } = setup({ admin: { lockedUntil: lockout.INDEFINITE } });
    const err = await core.loginAdmin(good).catch((e) => e);
    expect(err.code).toBe('ACCOUNT_LOCKED');
    expect(err.retryAfterMs).toBeUndefined();
  });

  test('a failing alert never changes the rejection', async () => {
    const { core, notify } = setup({ admin: { failedAttempts: 9 } });
    notify.mockImplementation(() => { throw new Error('sentry down'); });
    await expect(core.loginAdmin(bad)).rejects.toMatchObject({ code: 'INVALID_CREDENTIALS' });
  });
});

describe('throttle gates', () => {
  test('both the email+ip and the email-only keys are checked before any lookup', async () => {
    const { core, throttle, repository } = setup();
    await core.loginAdmin(good);
    const keys = throttle.hit.mock.calls.map((c) => c[0].key);
    expect(keys).toHaveLength(2);
    expect(keys[0]).toMatch(/^admin:[0-9a-f]{64}:1\.2\.3\.4$/);
    expect(keys[1]).toMatch(/^admin:[0-9a-f]{64}$/);
    expect(throttle.hit.mock.calls[0][0].max).toBe(5);
    expect(throttle.hit.mock.calls[1][0].max).toBe(10);
    expect(repository.findAdminByEmail).toHaveBeenCalled();
  });

  test('a denied gate returns 429 with retryAfterMs and never reaches bcrypt or the database', async () => {
    const { core, throttle, compare, repository } = setup();
    throttle.hit.mockResolvedValueOnce({ allowed: false, retryAfterMs: 90000 });
    await expect(core.loginAdmin(good)).rejects.toMatchObject({ status: 429, code: 'RATE_LIMITED', retryAfterMs: 90000 });
    expect(compare).not.toHaveBeenCalled();
    expect(repository.findAdminByEmail).not.toHaveBeenCalled();
  });

  test('the throttle key does not contain the plain email', async () => {
    const { core, throttle } = setup();
    await core.loginAdmin(good);
    for (const call of throttle.hit.mock.calls) expect(call[0].key).not.toContain('manzu');
  });
});