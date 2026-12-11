process.env.JWT_SECRET_STEPUP = 'test-stepup-secret-0123456789abcdef-0123456789';
const jwt = require('jsonwebtoken');
const { createAdminStepUpCore, T3_SCOPES, TTL_SECONDS } = require('../src/domains/auth/admin/admin-stepup.core');
const { hashPayload } = require('../src/core/authz/payload-hash');

const actor = { type: 'admin', id: 7, label: 'admin:7', role: 'SUPER_ADMIN' };
const db = { name: 'db' };

function setup({ verify = { ok: true, method: 'totp' }, gate = { allowed: true, retryAfterMs: 0 } } = {}) {
  const mfa = { verifyCode: jest.fn(async () => verify) };
  const throttle = { hit: jest.fn(async () => gate) };
  const events = [];
  const record = jest.fn(async (d, event, ctx) => { events.push({ d, event, ctx }); });
  return { core: createAdminStepUpCore({ mfa, throttle, record, db }), mfa, throttle, record, events };
}

const input = { adminId: 7, sessionId: 'fam-1', code: '123456', scope: 'admin.password.change', method: 'POST', path: '/api/admin/auth/password', body: { newPassword: 'abc' }, actor };

describe('admin step-up grant (A-03d)', () => {
  test('a fresh code yields a five-minute T3 token bound to this admin, session, scope and request hash', async () => {
    const { core, events } = setup();
    const result = await core.grant(input);
    expect(result).toMatchObject({ expiresIn: TTL_SECONDS, scope: 'admin.password.change' });
    const claims = jwt.verify(result.stepUpToken, process.env.JWT_SECRET_STEPUP, { issuer: 'manzu', audience: 'admin-stepup' });
    expect(claims).toMatchObject({ adminId: 7, sid: 'fam-1', scope: 'admin.password.change', tier: 'T3' });
    expect(claims.ph).toBe(hashPayload({ method: 'POST', path: '/api/admin/auth/password', body: { newPassword: 'abc' } }));
    expect(claims.exp - claims.iat).toBe(300);
    expect(claims.jti).toBeTruthy();
    expect(events[0].event).toMatchObject({ action: 'stepup.granted', entityId: 7, after: { scope: 'admin.password.change', tier: 'T3' } });
    expect(JSON.stringify(events)).not.toContain('abc');
    expect(JSON.stringify(events)).not.toContain('123456');
  });

  test('two grants never share a jti', async () => {
    const { core } = setup();
    const a = jwt.decode((await core.grant(input)).stepUpToken);
    const b = jwt.decode((await core.grant(input)).stepUpToken);
    expect(a.jti).not.toBe(b.jti);
  });

  test('a recovery code is accepted as the fresh proof (lost device)', async () => {
    const { core, mfa } = setup({ verify: { ok: true, method: 'recovery' } });
    await expect(core.grant({ ...input, code: 'ABCDE-FGHJK' })).resolves.toMatchObject({ method: 'recovery' });
    expect(mfa.verifyCode).toHaveBeenCalledWith({ adminId: 7, code: 'ABCDE-FGHJK', actor });
  });

  test('a wrong code is INVALID_MFA_CODE, audited as a denial, and issues nothing', async () => {
    const { core, events } = setup({ verify: { ok: false, reason: 'INVALID' } });
    await expect(core.grant(input)).rejects.toMatchObject({ status: 401, code: 'INVALID_MFA_CODE' });
    expect(events).toHaveLength(1);
    expect(events[0].event).toMatchObject({ action: 'security.stepup.denied', after: { scope: 'admin.password.change', tier: 'T3', reason: 'bad_code' } });
  });

  test('throttled: the gate runs first, and a denied gate never checks the code', async () => {
    const { core, mfa, throttle } = setup({ gate: { allowed: false, retryAfterMs: 45000 } });
    await expect(core.grant(input)).rejects.toMatchObject({ status: 429, code: 'RATE_LIMITED', retryAfterMs: 45000 });
    expect(mfa.verifyCode).not.toHaveBeenCalled();
    expect(throttle.hit).toHaveBeenCalledWith(expect.objectContaining({ class: 'stepup', key: 'admin:7', max: 5, lockoutMinutes: 15 }));
  });

  test('an unknown scope and a missing session are refused before anything is checked', async () => {
    const { core, mfa, throttle } = setup();
    await expect(core.grant({ ...input, scope: 'admin.everything' })).rejects.toMatchObject({ status: 400 });
    await expect(core.grant({ ...input, sessionId: null })).rejects.toMatchObject({ status: 401 });
    await expect(core.grant({ ...input, adminId: null })).rejects.toMatchObject({ status: 401 });
    expect(mfa.verifyCode).not.toHaveBeenCalled();
    expect(throttle.hit).not.toHaveBeenCalled();
  });

  test('the T3 scope list is exactly what A-03d protects', () => {
    expect([...T3_SCOPES]).toEqual(['admin.password.change', 'admin.recovery_codes.regenerate']);
  });
});
