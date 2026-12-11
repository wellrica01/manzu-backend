const crypto = require('crypto');
const { createAdminLoginCore } = require('../src/domains/auth/admin/admin-login.core');
const lockout = require('../src/core/auth/lockout');

function setup({ admin = {}, enforced = false, verifyCode, rehash } = {}) {
  const row = { id: 7, email: 'owner@manzu.ng', name: 'Owner', role: 'SUPER_ADMIN', password: 'hash-ok', passwordHashVersion: 2, tokenVersion: 3, failedAttempts: 0, lockedUntil: null, disabledAt: null, activatedAt: new Date('2025-07-21'), mfaEnrolledAt: new Date('2026-12-01'), ...admin };
  const updates = [];
  const repository = {
    findAdminByEmail: jest.fn(async () => row),
    findAdminById: jest.fn(async () => row),
    updateAdmin: jest.fn(async (id, data) => { updates.push(data); Object.assign(row, data); }),
  };
  const throttle = { hit: jest.fn(async () => ({ allowed: true, retryAfterMs: 0 })), reset: jest.fn(async () => {}) };
  const sessionCore = { startSession: jest.fn(async () => ({ token: 'access', refreshToken: 'refresh' })), logout: jest.fn(async () => {}) };
  const audit = jest.fn(async () => {});
  const notify = jest.fn();
  const mfa = {
    signChallenge: jest.fn(({ adminId, tokenVersion }) => 'challenge-for-' + adminId + '-tv' + tokenVersion),
    verifyChallenge: jest.fn((token) => {
      const m = /^challenge-for-(\d+)-tv(\d+)$/.exec(token);
      if (!m) { const e = new Error('expired'); e.status = 401; e.code = 'MFA_CHALLENGE_INVALID'; throw e; }
      return { adminId: Number(m[1]), tv: Number(m[2]) };
    }),
    challengeTtlSeconds: 300,
    verifyCode: verifyCode || jest.fn(async ({ code }) => (code === '123456' ? { ok: true, method: 'totp' } : { ok: false, reason: 'INVALID' })),
    enforced: () => enforced,
  };
  const core = createAdminLoginCore({
    repository, throttle, lockout, sessionCore, audit, notify, mfa, dummyHash: 'dummy',
    compare: async (plain, hash) => plain === 'right-password' && hash === 'hash-ok',
    upgrade: rehash ? { needs: (v) => Number(v) < 2, rehash } : null,
  });
  return { core, row, repository, throttle, sessionCore, audit, notify, mfa, updates };
}

const meta = { ip: '10.0.0.1', deviceInfo: 'Jest' };
const login = (core, password = 'right-password') => core.loginAdmin({ email: 'Owner@Manzu.ng', password, meta });

describe('password stage with MFA enrolled', () => {
  test('a correct password returns a challenge and NO session, cookie material or audit login', async () => {
    const { core, sessionCore, audit, mfa } = setup();
    const result = await login(core);
    expect(result).toEqual({ mfaRequired: true, challengeToken: 'challenge-for-7-tv3', expiresIn: 300 });
    expect(mfa.signChallenge).toHaveBeenCalledWith({ adminId: 7, tokenVersion: 3 });
    expect(sessionCore.startSession).not.toHaveBeenCalled();
    expect(audit).not.toHaveBeenCalled();
    expect(result.token).toBeUndefined();
    expect(result.refreshToken).toBeUndefined();
  });

  test('the failure counter is NOT cleared by a correct password: only the second factor clears it', async () => {
    const { core, row, updates } = setup({ admin: { failedAttempts: 4 } });
    await login(core);
    expect(row.failedAttempts).toBe(4);
    expect(updates.some((u) => 'failedAttempts' in u)).toBe(false);
  });

  test('a wrong password never produces a challenge and counts as a failure', async () => {
    const { core, row, mfa } = setup();
    await expect(login(core, 'wrong')).rejects.toMatchObject({ status: 401, code: 'INVALID_CREDENTIALS' });
    expect(mfa.signChallenge).not.toHaveBeenCalled();
    expect(row.failedAttempts).toBe(1);
  });

  test('a locked, disabled or INVITED admin gets no challenge', async () => {
    for (const [admin, code] of [[{ lockedUntil: new Date(Date.now() + 60000) }, 'ACCOUNT_LOCKED'], [{ disabledAt: new Date() }, 'INVALID_CREDENTIALS'], [{ activatedAt: null }, 'INVALID_CREDENTIALS']]) {
      const { core, mfa } = setup({ admin });
      await expect(login(core)).rejects.toMatchObject({ code });
      expect(mfa.signChallenge).not.toHaveBeenCalled();
    }
  });

  test('a legacy password hash is still upgraded at the password stage', async () => {
    const rehash = jest.fn(async () => ({ password: 'new-hash', passwordHashVersion: 2 }));
    const { core, row } = setup({ admin: { passwordHashVersion: 1 }, rehash });
    await login(core);
    expect(rehash).toHaveBeenCalledWith('right-password');
    expect(row.password).toBe('new-hash');
  });
});

describe('admin without MFA', () => {
  test('not enforced: signs in as before (so the owner can still reach the enrolment flow), method "password"', async () => {
    const { core, audit } = setup({ admin: { mfaEnrolledAt: null }, enforced: false });
    const result = await login(core);
    expect(result.token).toBe('access');
    expect(audit.mock.calls[0][0].after.method).toBe('password');
  });

  test('enforced: refused with MFA_ENROLMENT_REQUIRED and no session', async () => {
    const { core, sessionCore } = setup({ admin: { mfaEnrolledAt: null }, enforced: true });
    await expect(login(core)).rejects.toMatchObject({ status: 403, code: 'MFA_ENROLMENT_REQUIRED' });
    expect(sessionCore.startSession).not.toHaveBeenCalled();
  });

  test('enforced does not change the unknown-email or wrong-password answers', async () => {
    const { core } = setup({ admin: { mfaEnrolledAt: null }, enforced: true });
    await expect(login(core, 'wrong')).rejects.toMatchObject({ code: 'INVALID_CREDENTIALS' });
  });
});

describe('completeMfaLogin', () => {
  const complete = (core, code = '123456', token = 'challenge-for-7-tv3') => core.completeMfaLogin({ challengeToken: token, code, meta });

  test('a valid TOTP code starts the session, resets counters, stamps the login and audits method "totp"', async () => {
    const { core, row, sessionCore, audit, throttle } = setup({ admin: { failedAttempts: 3 } });
    const result = await complete(core);
    expect(result).toMatchObject({ token: 'access', refreshToken: 'refresh', recoveryReviewRequired: false });
    expect(row.failedAttempts).toBe(0);
    expect(row.lastLoginAt).toBeInstanceOf(Date);
    expect(sessionCore.startSession).toHaveBeenCalledTimes(1);
    expect(audit.mock.calls[0][0]).toMatchObject({ action: 'ADMIN_LOGIN', after: { method: 'totp', ip: '10.0.0.1' } });
    expect(throttle.reset).toHaveBeenCalled();
  });

  test('a recovery code signs in and flags the recovery review', async () => {
    const verifyCode = jest.fn(async () => ({ ok: true, method: 'recovery', remaining: 9, recoveryReviewRequired: true }));
    const { core, audit } = setup({ verifyCode });
    const result = await complete(core, 'ABCDE-FGHJK');
    expect(result.recoveryReviewRequired).toBe(true);
    expect(audit.mock.calls[0][0].after.method).toBe('recovery');
  });

  test('a wrong code is INVALID_MFA_CODE, starts no session and counts toward the same lockout', async () => {
    const { core, row, sessionCore } = setup();
    await expect(complete(core, '000000')).rejects.toMatchObject({ status: 401, code: 'INVALID_MFA_CODE' });
    expect(row.failedAttempts).toBe(1);
    expect(sessionCore.startSession).not.toHaveBeenCalled();
  });

  test('five wrong codes lock the account for 15 minutes; the next attempt is refused BEFORE the code is checked', async () => {
    const { core, row, notify, mfa } = setup();
    for (let i = 0; i < 5; i += 1) await expect(complete(core, '000000')).rejects.toMatchObject({ code: 'INVALID_MFA_CODE' });
    expect(row.failedAttempts).toBe(5);
    expect(row.lockedUntil.getTime()).toBeGreaterThan(Date.now() + 14 * 60 * 1000);
    expect(notify).not.toHaveBeenCalled();
    mfa.verifyCode.mockClear();
    await expect(complete(core, '123456')).rejects.toMatchObject({ status: 403, code: 'ACCOUNT_LOCKED' });
    expect(mfa.verifyCode).not.toHaveBeenCalled();
  });

  test('the tenth consecutive failure locks until a SUPER_ADMIN unlocks, and raises the alert', async () => {
    const { core, row, notify } = setup({ admin: { failedAttempts: 9 } });
    await expect(complete(core, '000000')).rejects.toMatchObject({ code: 'INVALID_MFA_CODE' });
    expect(row.failedAttempts).toBe(10);
    expect(notify).toHaveBeenCalledWith(expect.objectContaining({ action: 'admin.account.locked', severity: 'critical', after: expect.objectContaining({ indefinite: true }) }));
  });

  test('a tampered, expired or malformed challenge is MFA_CHALLENGE_INVALID', async () => {
    const { core, repository } = setup();
    for (const token of ['', 'garbage', null]) await expect(complete(core, '123456', token)).rejects.toMatchObject({ status: 401, code: 'MFA_CHALLENGE_INVALID' });
    expect(repository.findAdminById).not.toHaveBeenCalled();
  });

  test('a challenge dies when the admin changes: tokenVersion moved, disabled, MFA reset, or never activated', async () => {
    for (const admin of [{ tokenVersion: 4 }, { disabledAt: new Date() }, { mfaEnrolledAt: null }, { activatedAt: null }]) {
      const { core, mfa, sessionCore } = setup({ admin });
      await expect(complete(core)).rejects.toMatchObject({ code: 'MFA_CHALLENGE_INVALID' });
      expect(mfa.verifyCode).not.toHaveBeenCalled();
      expect(sessionCore.startSession).not.toHaveBeenCalled();
    }
  });

  test('throttled per admin and per IP: the gates run before any code is checked', async () => {
    const { core, throttle, mfa } = setup();
    throttle.hit.mockResolvedValueOnce({ allowed: false, retryAfterMs: 30000 });
    await expect(complete(core)).rejects.toMatchObject({ status: 429, code: 'RATE_LIMITED', retryAfterMs: 30000 });
    expect(mfa.verifyCode).not.toHaveBeenCalled();
    const keys = (await (async () => { const s = setup(); await complete(s.core); return s.throttle.hit.mock.calls.map((c) => c[0].key); })());
    expect(keys).toEqual(['admin:mfa:7:10.0.0.1', 'admin:mfa:7']);
  });

  test('fail-closed: if the login audit write fails, the session is revoked and the login fails', async () => {
    const { core, sessionCore, audit } = setup();
    audit.mockRejectedValueOnce(new Error('audit down'));
    await expect(complete(core)).rejects.toThrow('audit down');
    expect(sessionCore.logout).toHaveBeenCalledWith('refresh');
  });
});
