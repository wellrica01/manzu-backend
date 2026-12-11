const crypto = require('crypto');
process.env.FIELD_ENC_KEY = crypto.randomBytes(32).toString('base64');
process.env.ADMIN_TOKEN_PEPPER = 'test-token-pepper-0123456789abcdef-0123456789';

const fieldCrypto = require('../src/core/crypto/field-crypto');
const totp = require('../src/core/auth/totp');
const recovery = require('../src/core/auth/recovery-codes');
const { createAdminMfaCore } = require('../src/domains/auth/admin/admin-mfa.core');

const actor = { type: 'admin', id: 7, label: 'owner@manzu.ng', role: 'SUPER_ADMIN' };
const NOW = new Date('2026-12-10T10:00:00Z');

// ---- tiny in-memory database that understands exactly the filters the core uses ----
function matches(row, where = {}) {
  return Object.entries(where).every(([key, cond]) => {
    if (key === 'OR') return cond.some((alt) => matches(row, alt));
    const value = row[key];
    if (cond === null) return value === null || value === undefined;
    if (cond && typeof cond === 'object' && 'lt' in cond) return value !== null && value !== undefined && value < cond.lt;
    return value === cond;
  });
}

function makeDb(adminOverrides = {}) {
  const state = {
    admin: { id: 7, email: 'owner@manzu.ng', disabledAt: null, mfaSecretEnc: null, mfaEnrolledAt: null, mfaLastStep: null, recoveryReviewPending: false, ...adminOverrides },
    codes: [],
    nextId: 1,
  };
  const pick = (row, select) => (select ? Object.fromEntries(Object.keys(select).map((k) => [k, row[k] === undefined ? null : row[k]])) : { ...row });
  const db = {
    adminUser: {
      findUnique: async ({ where, select }) => (where.id === state.admin.id ? pick(state.admin, select) : null),
      updateMany: async ({ where, data }) => (matches(state.admin, where) ? (Object.assign(state.admin, data), { count: 1 }) : { count: 0 }),
      update: async ({ data }) => { Object.assign(state.admin, data); return { ...state.admin }; },
    },
    adminRecoveryCode: {
      deleteMany: async ({ where }) => { const before = state.codes.length; state.codes = state.codes.filter((c) => !matches(c, where)); return { count: before - state.codes.length }; },
      createMany: async ({ data }) => { for (const d of data) state.codes.push({ id: state.nextId++, usedAt: null, ...d }); return { count: data.length }; },
      updateMany: async ({ where, data }) => {
        const hit = state.codes.filter((c) => matches(c, where));
        hit.forEach((c) => Object.assign(c, data));
        return { count: hit.length };
      },
      count: async ({ where }) => state.codes.filter((c) => matches(c, where)).length,
    },
    $transaction: async (fn) => {
      const snapshot = JSON.parse(JSON.stringify(state));
      try {
        return await fn(db);
      } catch (error) {
        state.admin = snapshot.admin; state.codes = snapshot.codes; state.nextId = snapshot.nextId;
        throw error;
      }
    },
  };
  return { db, state };
}

function build({ adminOverrides, recordImpl, throttleImpl, now = () => NOW } = {}) {
  const { db, state } = makeDb(adminOverrides);
  const events = [];
  const record = recordImpl || jest.fn(async (tx, event, ctx) => { events.push({ tx, event, ctx }); });
  const throttle = throttleImpl || { hit: jest.fn(async () => ({ allowed: true, retryAfterMs: 0 })), reset: jest.fn(async () => {}) };
  const core = createAdminMfaCore({ prisma: db, fieldCrypto, totp, recovery, throttle, record, now });
  return { core, db, state, events, record, throttle };
}

const codeFor = (secret, when = NOW) => totp.hotp(totp.base32Decode(secret), totp.stepAt(when.getTime()), 6);

async function enrolled(options) {
  const ctx = build(options);
  const { secret } = await ctx.core.beginEnrolment({ adminId: 7 });
  const { recoveryCodes } = await ctx.core.confirmEnrolment({ adminId: 7, code: codeFor(secret), actor });
  return { ...ctx, secret, recoveryCodes };
}

describe('beginEnrolment', () => {
  test('stores the secret ENCRYPTED and still pending, returns it once with an otpauth URI', async () => {
    const { core, state } = build();
    const result = await core.beginEnrolment({ adminId: 7 });
    expect(result.secret).toMatch(/^[A-Z2-7]{32}$/);
    expect(result.otpauthUri).toContain('otpauth://totp/Manzu%20Admin:owner%40manzu.ng');
    expect(result.otpauthUri).toContain('secret=' + result.secret);
    expect(state.admin.mfaSecretEnc).toMatch(/^v1\./);
    expect(state.admin.mfaSecretEnc).not.toContain(result.secret);
    expect(fieldCrypto.decrypt(state.admin.mfaSecretEnc, 'AdminUser:7:mfaSecret')).toBe(result.secret);
    expect(state.admin.mfaEnrolledAt).toBeNull();
  });

  test('can be restarted while pending (the old pending secret is replaced)', async () => {
    const { core } = build();
    const first = await core.beginEnrolment({ adminId: 7 });
    const second = await core.beginEnrolment({ adminId: 7 });
    expect(second.secret).not.toBe(first.secret);
  });

  test('refuses once enrolled, and for disabled or unknown admins', async () => {
    const done = await enrolled();
    await expect(done.core.beginEnrolment({ adminId: 7 })).rejects.toMatchObject({ status: 409, code: 'MFA_ALREADY_ENROLLED' });
    await expect(build({ adminOverrides: { disabledAt: new Date() } }).core.beginEnrolment({ adminId: 7 })).rejects.toMatchObject({ status: 404 });
    await expect(build().core.beginEnrolment({ adminId: 99 })).rejects.toMatchObject({ status: 404 });
  });
});

describe('confirmEnrolment', () => {
  test('a valid code activates MFA, records the step, creates ten hashed recovery codes and audits', async () => {
    const { core, state, events, db } = build();
    const { secret } = await core.beginEnrolment({ adminId: 7 });
    const result = await core.confirmEnrolment({ adminId: 7, code: codeFor(secret), actor });

    expect(result.recoveryCodes).toHaveLength(10);
    expect(state.admin.mfaEnrolledAt).toEqual(NOW);
    expect(state.admin.mfaLastStep).toBe(totp.stepAt(NOW.getTime()));
    expect(state.codes).toHaveLength(10);
    for (const plain of result.recoveryCodes) {
      expect(state.codes.some((c) => c.codeHash === recovery.hashRecoveryCode(plain))).toBe(true);
    }
    expect(JSON.stringify(state.codes)).not.toContain(result.recoveryCodes[0].replace('-', ''));

    expect(events).toHaveLength(1);
    expect(events[0].tx).toBe(db);
    expect(events[0].event).toMatchObject({ action: 'admin.mfa.enrolled', entityId: 7, visibility: 'admin', after: { method: 'totp', recoveryCodeCount: 10 } });
    expect(JSON.stringify(events[0].event)).not.toContain(secret);
    expect(JSON.stringify(events[0].event)).not.toContain(result.recoveryCodes[0]);
  });

  test('onActivated runs inside the enrolment transaction; if it throws, nothing is activated and no codes remain', async () => {
    const { core, state, db } = build();
    const { secret } = await core.beginEnrolment({ adminId: 7 });
    let seenTx = null;
    const hook = jest.fn(async (tx) => { seenTx = tx; });
    await core.confirmEnrolment({ adminId: 7, code: codeFor(secret), actor, onActivated: hook });
    expect(seenTx).toBe(db);
    expect(state.admin.mfaEnrolledAt).toEqual(NOW);

    const second = build();
    const pending = await second.core.beginEnrolment({ adminId: 7 });
    await expect(second.core.confirmEnrolment({ adminId: 7, code: codeFor(pending.secret), actor, onActivated: async () => { throw new Error('activation failed'); } })).rejects.toThrow('activation failed');
    expect(second.state.admin.mfaEnrolledAt).toBeNull();
    expect(second.state.codes).toHaveLength(0);
  });

  test('a wrong code is INVALID_MFA_CODE and changes nothing', async () => {
    const { core, state } = build();
    const { secret } = await core.beginEnrolment({ adminId: 7 });
    const good = codeFor(secret);
    const wrong = good === '000000' ? '000001' : '000000';
    await expect(core.confirmEnrolment({ adminId: 7, code: wrong, actor })).rejects.toMatchObject({ status: 401, code: 'INVALID_MFA_CODE' });
    expect(state.admin.mfaEnrolledAt).toBeNull();
    expect(state.codes).toHaveLength(0);
  });

  test('without a pending secret, or when already enrolled, it is a 409', async () => {
    await expect(build().core.confirmEnrolment({ adminId: 7, code: '123456', actor })).rejects.toMatchObject({ code: 'NO_PENDING_ENROLMENT' });
    const done = await enrolled();
    await expect(done.core.confirmEnrolment({ adminId: 7, code: '123456', actor })).rejects.toMatchObject({ code: 'MFA_ALREADY_ENROLLED' });
  });

  test('attempts are throttled and the throttle denial is a 429 with retry-after', async () => {
    const throttleImpl = { hit: jest.fn(async () => ({ allowed: false, retryAfterMs: 60000 })), reset: jest.fn() };
    const { core } = build({ throttleImpl });
    await expect(core.confirmEnrolment({ adminId: 7, code: '123456', actor })).rejects.toMatchObject({ status: 429, code: 'RATE_LIMITED', retryAfterMs: 60000 });
    expect(throttleImpl.hit).toHaveBeenCalledWith(expect.objectContaining({ class: 'mfa', key: 'enrol:7', max: 5 }));
  });

  test('fail-closed: if the audit write fails, nothing is activated and no recovery codes remain', async () => {
    const recordImpl = jest.fn(async () => { throw new Error('audit down'); });
    const { core, state } = build({ recordImpl });
    const { secret } = await core.beginEnrolment({ adminId: 7 });
    await expect(core.confirmEnrolment({ adminId: 7, code: codeFor(secret), actor })).rejects.toThrow('audit down');
    expect(state.admin.mfaEnrolledAt).toBeNull();
    expect(state.codes).toHaveLength(0);
  });
});

describe('verifyCode: TOTP', () => {
  const LATER = new Date(NOW.getTime() + 60 * 1000);

  test('accepts a fresh code and advances the stored step', async () => {
    const ctx = await enrolled();
    const core2 = createAdminMfaCore({ prisma: ctx.db, fieldCrypto, totp, recovery, throttle: ctx.throttle, record: ctx.record, now: () => LATER });
    const result = await core2.verifyCode({ adminId: 7, code: codeFor(ctx.secret, LATER), actor });
    expect(result).toEqual({ ok: true, method: 'totp' });
    expect(ctx.state.admin.mfaLastStep).toBe(totp.stepAt(LATER.getTime()));
  });

  test('the same code cannot be used twice (replay), nor an older step after a newer one', async () => {
    const ctx = await enrolled();
    // the enrolment code (step S) is already spent
    expect(await ctx.core.verifyCode({ adminId: 7, code: codeFor(ctx.secret), actor })).toMatchObject({ ok: false, reason: 'REPLAYED' });
  });

  test('two concurrent requests with the same fresh code: exactly one succeeds', async () => {
    const ctx = await enrolled();
    const later = new Date(NOW.getTime() + 90 * 1000);
    const core2 = createAdminMfaCore({ prisma: ctx.db, fieldCrypto, totp, recovery, throttle: ctx.throttle, record: ctx.record, now: () => later });
    const code = codeFor(ctx.secret, later);
    const results = await Promise.all([core2.verifyCode({ adminId: 7, code, actor }), core2.verifyCode({ adminId: 7, code, actor })]);
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect(results.filter((r) => !r.ok)[0].reason).toMatch(/REPLAYED/);
  });

  test('wrong, malformed and not-enrolled all return ok:false and never throw', async () => {
    const ctx = await enrolled();
    const later = new Date(NOW.getTime() + 120 * 1000);
    const core2 = createAdminMfaCore({ prisma: ctx.db, fieldCrypto, totp, recovery, throttle: ctx.throttle, record: ctx.record, now: () => later });
    const good = codeFor(ctx.secret, later);
    const wrong = good === '000000' ? '000001' : '000000';
    expect(await core2.verifyCode({ adminId: 7, code: wrong, actor })).toMatchObject({ ok: false, reason: 'INVALID' });
    expect(await core2.verifyCode({ adminId: 7, code: 'abc', actor })).toMatchObject({ ok: false, reason: 'MALFORMED' });
    expect(await build().core.verifyCode({ adminId: 7, code: '123456', actor })).toEqual({ ok: false, reason: 'NOT_ENROLLED' });
    expect(await build().core.verifyCode({ adminId: 99, code: '123456', actor })).toEqual({ ok: false, reason: 'NOT_ENROLLED' });
  });

  test('a disabled admin cannot verify', async () => {
    const ctx = await enrolled();
    ctx.state.admin.disabledAt = new Date();
    expect(await ctx.core.verifyCode({ adminId: 7, code: '123456', actor })).toEqual({ ok: false, reason: 'NOT_ENROLLED' });
  });

  test('an unreadable secret (key lost or value tampered) fails closed without leaking detail', async () => {
    const ctx = await enrolled();
    ctx.state.admin.mfaSecretEnc = ctx.state.admin.mfaSecretEnc.slice(0, -4) + 'AAAA';
    const spy = jest.spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect(await ctx.core.verifyCode({ adminId: 7, code: '123456', actor })).toEqual({ ok: false, reason: 'SECRET_UNREADABLE' });
      expect(JSON.stringify(spy.mock.calls)).not.toContain(ctx.secret);
    } finally { spy.mockRestore(); }
  });

  test('a ciphertext moved to another admin row does not decrypt (AAD binding)', async () => {
    const ctx = await enrolled();
    const { db, state } = makeDb({ id: 8, mfaSecretEnc: ctx.state.admin.mfaSecretEnc, mfaEnrolledAt: NOW });
    const core8 = createAdminMfaCore({ prisma: db, fieldCrypto, totp, recovery, throttle: ctx.throttle, record: ctx.record, now: () => NOW });
    const spy = jest.spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect(await core8.verifyCode({ adminId: 8, code: codeFor(ctx.secret), actor })).toEqual({ ok: false, reason: 'SECRET_UNREADABLE' });
    } finally { spy.mockRestore(); }
    expect(state.admin.id).toBe(8);
  });
});

describe('verifyCode: recovery codes', () => {
  test('a recovery code works once, is audited in the same transaction, and flags a recovery review', async () => {
    const ctx = await enrolled();
    const code = ctx.recoveryCodes[3];
    const first = await ctx.core.verifyCode({ adminId: 7, code: code.toLowerCase(), actor });
    expect(first).toEqual({ ok: true, method: 'recovery', remaining: 9, recoveryReviewRequired: true });
    expect(ctx.state.admin.recoveryReviewPending).toBe(true);

    const used = ctx.events.find((e) => e.event.action === 'admin.recovery_code.used');
    expect(used.tx).toBe(ctx.db);
    expect(used.event.after).toEqual({ remaining: 9 });
    expect(JSON.stringify(used.event)).not.toContain(code);

    expect(await ctx.core.verifyCode({ adminId: 7, code, actor })).toEqual({ ok: false, reason: 'INVALID' });
  });

  test('concurrent use of one recovery code: exactly one succeeds', async () => {
    const ctx = await enrolled();
    const code = ctx.recoveryCodes[0];
    const results = await Promise.all([ctx.core.verifyCode({ adminId: 7, code, actor }), ctx.core.verifyCode({ adminId: 7, code, actor })]);
    expect(results.filter((r) => r.ok)).toHaveLength(1);
  });

  test('an unknown but well-formed code is simply invalid', async () => {
    const ctx = await enrolled();
    expect(await ctx.core.verifyCode({ adminId: 7, code: 'ABCDE-FGHJK', actor })).toEqual({ ok: false, reason: 'INVALID' });
  });

  test('fail-closed: if the audit write fails the code is NOT consumed', async () => {
    const ctx = await enrolled();
    ctx.record.mockImplementationOnce(async () => { throw new Error('audit down'); });
    await expect(ctx.core.verifyCode({ adminId: 7, code: ctx.recoveryCodes[1], actor })).rejects.toThrow('audit down');
    expect(ctx.state.codes.filter((c) => c.usedAt).length).toBe(0);
    expect(ctx.state.admin.recoveryReviewPending).toBe(false);
  });

  test('ten codes work once each and then none are left', async () => {
    const ctx = await enrolled();
    for (const code of ctx.recoveryCodes) expect((await ctx.core.verifyCode({ adminId: 7, code, actor })).ok).toBe(true);
    expect((await ctx.core.getStatus({ adminId: 7 })).recoveryCodesRemaining).toBe(0);
    for (const code of ctx.recoveryCodes) expect((await ctx.core.verifyCode({ adminId: 7, code, actor })).ok).toBe(false);
  });
});

describe('regenerateRecoveryCodes and getStatus', () => {
  test('replaces every code (old ones die), clears the review flag, audits', async () => {
    const ctx = await enrolled();
    await ctx.core.verifyCode({ adminId: 7, code: ctx.recoveryCodes[0], actor });
    expect((await ctx.core.getStatus({ adminId: 7 }))).toEqual({ enrolled: true, recoveryCodesRemaining: 9, recoveryReviewPending: true });

    const { recoveryCodes } = await ctx.core.regenerateRecoveryCodes({ adminId: 7, actor });
    expect(recoveryCodes).toHaveLength(10);
    expect(ctx.state.codes).toHaveLength(10);
    expect(ctx.state.admin.recoveryReviewPending).toBe(false);
    expect(await ctx.core.verifyCode({ adminId: 7, code: ctx.recoveryCodes[1], actor })).toEqual({ ok: false, reason: 'INVALID' });
    expect((await ctx.core.verifyCode({ adminId: 7, code: recoveryCodes[0], actor })).ok).toBe(true);
    expect(ctx.events.some((e) => e.event.action === 'admin.recovery_codes.regenerated' && e.event.after.count === 10)).toBe(true);
  });

  test('requires enrolment', async () => {
    await expect(build().core.regenerateRecoveryCodes({ adminId: 7, actor })).rejects.toMatchObject({ code: 'MFA_NOT_ENROLLED' });
  });

  test('status never exposes secrets', async () => {
    const ctx = await enrolled();
    const status = await ctx.core.getStatus({ adminId: 7 });
    expect(Object.keys(status).sort()).toEqual(['enrolled', 'recoveryCodesRemaining', 'recoveryReviewPending']);
  });
});
