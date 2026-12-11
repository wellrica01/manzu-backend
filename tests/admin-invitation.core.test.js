const crypto = require('crypto');
process.env.FIELD_ENC_KEY = crypto.randomBytes(32).toString('base64');
process.env.ADMIN_TOKEN_PEPPER = 'test-token-pepper-0123456789abcdef-0123456789';
process.env.ADMIN_PASSWORD_PEPPER = 'test-admin-pepper-0123456789abcdef-0123456789';

const fieldCrypto = require('../src/core/crypto/field-crypto');
const totp = require('../src/core/auth/totp');
const recovery = require('../src/core/auth/recovery-codes');
const tokens = require('../src/core/auth/invitation-token');
const roles = require('../src/core/authz/admin-roles');
const { PasswordPolicyError } = require('../src/core/auth/admin-password-policy');
const { createAdminMfaCore } = require('../src/domains/auth/admin/admin-mfa.core');
const { createAdminInvitationCore, INVITE_TTL_MS, ENROL_TTL_MS } = require('../src/domains/auth/admin/admin-invitation.core');

const T0 = new Date('2026-12-10T10:00:00Z');
const cliActor = { type: 'system', id: null, label: 'cli:yusuf', role: 'cli' };

// ---------- in-memory database with real rollback ----------
function matches(row, where = {}) {
  return Object.entries(where).every(([key, cond]) => {
    if (key === 'OR') return cond.some((alt) => matches(row, alt));
    const value = row[key] === undefined ? null : row[key];
    if (cond === null) return value === null;
    if (cond && typeof cond === 'object' && !(cond instanceof Date)) {
      if ('not' in cond) return cond.not === null ? value !== null : value !== cond.not;
      if ('lt' in cond) return value !== null && value < cond.lt;
    }
    return value === cond;
  });
}
const project = (row, select) => (select ? Object.fromEntries(Object.keys(select).map((k) => [k, row[k] === undefined ? null : row[k]])) : { ...row });

function makeDb() {
  const state = { users: [], invitations: [], grants: [], codes: [], refresh: [], nextId: 1 };
  const nid = () => state.nextId++;
  const table = (name, defaults = () => ({})) => ({
    create: async ({ data, select }) => { const row = { id: nid(), createdAt: new Date(), ...defaults(), ...data }; state[name].push(row); return project(row, select); },
    findUnique: async ({ where, select }) => { const row = state[name].find((r) => matches(r, where)); return row ? project(row, select) : null; },
    updateMany: async ({ where, data }) => { const hit = state[name].filter((r) => matches(r, where)); hit.forEach((r) => Object.assign(r, data)); return { count: hit.length }; },
    deleteMany: async ({ where }) => { const before = state[name].length; state[name] = state[name].filter((r) => !matches(r, where)); return { count: before - state[name].length }; },
    count: async ({ where }) => state[name].filter((r) => matches(r, where)).length,
  });
  const db = {
    state,
    adminUser: {
      ...table('users', () => ({ disabledAt: null, activatedAt: null, mfaSecretEnc: null, mfaEnrolledAt: null, mfaLastStep: null, recoveryReviewPending: false })),
      update: async ({ where, data }) => {
        const row = state.users.find((r) => matches(r, where));
        for (const [k, v] of Object.entries(data)) row[k] = v && typeof v === 'object' && 'increment' in v ? (row[k] || 0) + v.increment : v;
        return { ...row };
      },
    },
    adminInvitation: {
      ...table('invitations', () => ({ usedAt: null, revokedAt: null, passwordSetAt: null })),
      findFirst: async ({ where, orderBy, select }) => {
        const rows = state.invitations.filter((r) => matches(r, where));
        if (orderBy && orderBy.createdAt === 'desc') rows.sort((a, b) => b.id - a.id);
        return rows[0] ? project(rows[0], select) : null;
      },
    },
    adminRoleGrant: table('grants'),
    adminRefreshToken: table('refresh', () => ({ revokedAt: null })),
    adminRecoveryCode: {
      ...table('codes', () => ({ usedAt: null })),
      createMany: async ({ data }) => { data.forEach((d) => state.codes.push({ id: nid(), usedAt: null, ...d })); return { count: data.length }; },
    },
    $transaction: async (fn) => {
      const snapshot = JSON.stringify(state);
      try { return await fn(db); } catch (error) { Object.assign(state, JSON.parse(snapshot, (k, v) => (typeof v === 'string' && /^\d{4}-\d\d-\d\dT.*Z$/.test(v) ? new Date(v) : v))); throw error; }
    },
  };
  return db;
}

function build({ nowRef = { value: T0 }, recordImpl } = {}) {
  const db = makeDb();
  const events = [];
  const record = recordImpl || (async (tx, event, ctx) => { events.push({ event, actor: ctx.actor }); });
  const passwordService = {
    setPassword: jest.fn(async ({ adminId, newPassword }) => {
      if (newPassword === 'weak') throw new PasswordPolicyError('TOO_WEAK', 'too weak');
      const row = db.state.users.find((u) => u.id === adminId);
      row.password = 'hash-of-' + newPassword;
    }),
  };
  const now = () => nowRef.value;
  const mfa = createAdminMfaCore({
    prisma: db, fieldCrypto, totp, recovery, record, now,
    throttle: { hit: async () => ({ allowed: true, retryAfterMs: 0 }), reset: async () => {} },
  });
  const hasher = { hashPassword: jest.fn(async (p) => 'unusable-' + crypto.createHash('sha1').update(p).digest('hex')), CURRENT_VERSION: 2 };
  const core = createAdminInvitationCore({ prisma: db, passwordService, mfa, tokens, hasher, roles, record, now });
  return { core, db, events, passwordService, hasher, nowRef };
}

const codeFor = (secret, when) => totp.hotp(totp.base32Decode(secret), totp.stepAt(when.getTime()), 6);

async function invitedAndEnrolling(options, roleList = ['OPERATIONS', 'SUPPORT']) {
  const ctx = build(options);
  const invite = await ctx.core.createInvitation({ name: 'Amina Bello', email: 'Amina@Manzu.ng', roles: roleList, createdBy: 1, actor: cliActor, via: 'cli:bootstrap' });
  await ctx.core.setPassword({ token: invite.token, password: 'Xk9#mQ2vLp8wZr4T' });
  const { secret } = await ctx.core.beginMfa({ token: invite.token });
  return { ...ctx, invite, secret };
}

describe('createInvitation', () => {
  test('creates an INVITED account with an unusable password, a hashed single-use token and NO active grant', async () => {
    const { core, db, events, hasher } = build();
    const result = await core.createInvitation({ name: ' Amina Bello ', email: 'Amina@Manzu.NG', roles: ['OPERATIONS'], createdBy: 1, actor: cliActor, via: 'cli:bootstrap' });

    expect(result.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(result.expiresAt).toEqual(new Date(T0.getTime() + INVITE_TTL_MS));

    const user = db.state.users[0];
    expect(user).toMatchObject({ email: 'amina@manzu.ng', name: 'Amina Bello', activatedAt: null, disabledAt: null, role: 'SUPPORT', passwordHashVersion: 2 });
    expect(user.password).toMatch(/^unusable-/);
    expect(hasher.hashPassword.mock.calls[0][0]).toMatch(/^[0-9a-f]{64}$/);

    const row = db.state.invitations[0];
    expect(row).toMatchObject({ adminId: user.id, purpose: 'INVITE', roles: ['OPERATIONS'], createdBy: 1, createdByLabel: 'cli:yusuf' });
    expect(row.tokenHash).toBe(tokens.hashToken(result.token));
    expect(JSON.stringify(db.state)).not.toContain(result.token);
    expect(db.state.grants).toHaveLength(0);

    expect(events).toHaveLength(1);
    expect(events[0].event).toMatchObject({ action: 'admin.created', severity: 'critical', after: { email: 'amina@manzu.ng', role: 'OPERATIONS', state: 'INVITED', via: 'cli:bootstrap' } });
    expect(events[0].actor).toBe(cliActor);
    expect(JSON.stringify(events)).not.toContain(result.token);
  });

  test('a SUPER_ADMIN invitation maps to the legacy SUPER_ADMIN role; every narrower role maps to SUPPORT', async () => {
    const a = build();
    await a.core.createInvitation({ name: 'A', email: 'a@x.ng', roles: ['SUPER_ADMIN'], actor: cliActor });
    expect(a.db.state.users[0].role).toBe('SUPER_ADMIN');
    const b = build();
    await b.core.createInvitation({ name: 'B', email: 'b@x.ng', roles: ['FINANCE'], actor: cliActor });
    expect(b.db.state.users[0].role).toBe('SUPPORT');
  });

  test('refuses a duplicate email, bad input, unknown roles and forbidden combinations - writing nothing', async () => {
    const { core, db } = build();
    await core.createInvitation({ name: 'A', email: 'a@x.ng', roles: ['SUPPORT'], actor: cliActor });
    await expect(core.createInvitation({ name: 'A2', email: 'A@X.ng', roles: ['SUPPORT'], actor: cliActor })).rejects.toMatchObject({ status: 409 });
    await expect(core.createInvitation({ name: '', email: 'b@x.ng', roles: ['SUPPORT'], actor: cliActor })).rejects.toMatchObject({ status: 400 });
    await expect(core.createInvitation({ name: 'B', email: 'not-an-email', roles: ['SUPPORT'], actor: cliActor })).rejects.toMatchObject({ status: 400 });
    await expect(core.createInvitation({ name: 'B', email: 'b@x.ng', roles: ['ROOT'], actor: cliActor })).rejects.toMatchObject({ reason: 'UNKNOWN_ROLE' });
    await expect(core.createInvitation({ name: 'B', email: 'b@x.ng', roles: [], actor: cliActor })).rejects.toMatchObject({ reason: 'EMPTY' });
    await expect(core.createInvitation({ name: 'B', email: 'b@x.ng', roles: ['FINANCE', 'SUPER_ADMIN'], actor: cliActor })).rejects.toMatchObject({ reason: 'FORBIDDEN_COMBINATION' });
    expect(db.state.users).toHaveLength(1);
  });

  test('fail-closed: if the audit write fails, neither the account nor the invitation exists', async () => {
    const { core, db } = build({ recordImpl: async () => { throw new Error('audit down'); } });
    await expect(core.createInvitation({ name: 'A', email: 'a@x.ng', roles: ['SUPPORT'], actor: cliActor })).rejects.toThrow('audit down');
    expect(db.state.users).toHaveLength(0);
    expect(db.state.invitations).toHaveLength(0);
  });
});

describe('link validation (one generic refusal)', () => {
  const refused = { status: 400, code: 'INVITATION_INVALID' };

  test('malformed and unknown tokens are refused identically', async () => {
    const { core } = build();
    for (const token of [undefined, null, '', 'short', 'x'.repeat(43), tokens.generateToken()]) {
      await expect(core.inspect({ token })).rejects.toMatchObject(refused);
    }
  });

  test('an expired link is refused', async () => {
    const nowRef = { value: T0 };
    const { core } = build({ nowRef });
    const { token } = await core.createInvitation({ name: 'A', email: 'a@x.ng', roles: ['SUPPORT'], actor: cliActor });
    await expect(core.inspect({ token })).resolves.toMatchObject({ step: 'PASSWORD' });
    nowRef.value = new Date(T0.getTime() + INVITE_TTL_MS);
    await expect(core.inspect({ token })).rejects.toMatchObject(refused);
  });

  test('a disabled account, a revoked link and a used link are refused', async () => {
    const a = build();
    const ia = await a.core.createInvitation({ name: 'A', email: 'a@x.ng', roles: ['SUPPORT'], actor: cliActor });
    a.db.state.users[0].disabledAt = new Date();
    await expect(a.core.inspect({ token: ia.token })).rejects.toMatchObject(refused);

    const b = build();
    const ib = await b.core.createInvitation({ name: 'B', email: 'b@x.ng', roles: ['SUPPORT'], actor: cliActor });
    b.db.state.invitations[0].revokedAt = new Date();
    await expect(b.core.inspect({ token: ib.token })).rejects.toMatchObject(refused);

    const c = build();
    const ic = await c.core.createInvitation({ name: 'C', email: 'c@x.ng', roles: ['SUPPORT'], actor: cliActor });
    c.db.state.invitations[0].usedAt = new Date();
    await expect(c.core.inspect({ token: ic.token })).rejects.toMatchObject(refused);
  });

  test('an INVITE link for an account that is already active is refused', async () => {
    const { core, db } = build();
    const { token } = await core.createInvitation({ name: 'A', email: 'a@x.ng', roles: ['SUPPORT'], actor: cliActor });
    db.state.users[0].activatedAt = new Date();
    await expect(core.inspect({ token })).rejects.toMatchObject(refused);
  });
});

describe('the three-step flow', () => {
  test('inspect reports the step; setPassword hands the policy to A-03a and advances; policy refusals do not advance', async () => {
    const { core, passwordService, db, invite } = await (async () => { const ctx = build(); const invite = await ctx.core.createInvitation({ name: 'A', email: 'a@x.ng', roles: ['SUPPORT'], actor: cliActor }); return { ...ctx, invite }; })();

    expect(await core.inspect({ token: invite.token })).toMatchObject({ email: 'a@x.ng', name: 'A', purpose: 'INVITE', step: 'PASSWORD' });
    await expect(core.setPassword({ token: invite.token, password: 'weak' })).rejects.toMatchObject({ code: 'PASSWORD_REJECTED', reason: 'TOO_WEAK' });
    expect(db.state.invitations[0].passwordSetAt).toBeNull();

    await expect(core.setPassword({ token: invite.token, password: 'Xk9#mQ2vLp8wZr4T' })).resolves.toEqual({ step: 'MFA' });
    expect(passwordService.setPassword).toHaveBeenLastCalledWith(expect.objectContaining({ adminId: db.state.users[0].id, newPassword: 'Xk9#mQ2vLp8wZr4T', via: 'invitation', revokeSessions: false }));
    expect(db.state.invitations[0].passwordSetAt).toEqual(T0);
    expect(await core.inspect({ token: invite.token })).toMatchObject({ step: 'MFA' });
  });

  test('MFA cannot start or finish before a password is set', async () => {
    const { core } = build();
    const { token } = await core.createInvitation({ name: 'A', email: 'a@x.ng', roles: ['SUPPORT'], actor: cliActor });
    await expect(core.beginMfa({ token })).rejects.toMatchObject({ status: 409, code: 'PASSWORD_REQUIRED' });
    await expect(core.complete({ token, code: '123456' })).rejects.toMatchObject({ status: 409, code: 'PASSWORD_REQUIRED' });
  });

  test('completion: ONE transaction activates the account, creates the grants, consumes the link and returns ten recovery codes', async () => {
    const ctx = await invitedAndEnrolling();
    const { core, db, events, invite, secret } = ctx;

    const result = await core.complete({ token: invite.token, code: codeFor(secret, T0) });
    expect(result.next).toBe('LOGIN');
    expect(result.recoveryCodes).toHaveLength(10);

    const user = db.state.users[0];
    expect(user.activatedAt).toEqual(T0);
    expect(user.mfaEnrolledAt).toEqual(T0);
    expect(db.state.invitations[0].usedAt).toEqual(T0);
    expect(db.state.grants.map((g) => g.role).sort()).toEqual(['OPERATIONS', 'SUPPORT']);
    expect(db.state.grants.every((g) => g.adminId === user.id && g.grantedBy === 1)).toBe(true);
    expect(db.state.codes).toHaveLength(10);

    const actions = events.map((e) => e.event.action);
    expect(actions).toEqual(expect.arrayContaining(['admin.mfa.enrolled', 'admin.role.granted', 'admin.activated']));
    expect(events.filter((e) => e.event.action === 'admin.role.granted')).toHaveLength(2);
    expect(JSON.stringify(events)).not.toContain(secret);
    expect(JSON.stringify(events)).not.toContain(result.recoveryCodes[0]);
  });

  test('atomic: if the final audit write fails, NOTHING is activated and no recovery codes remain', async () => {
    let failOn = null;
    const recordImpl = async (tx, event) => { if (event.action === failOn) throw new Error('audit down'); };
    const ctx = await invitedAndEnrolling({ recordImpl });
    failOn = 'admin.activated';
    await expect(ctx.core.complete({ token: ctx.invite.token, code: codeFor(ctx.secret, T0) })).rejects.toThrow('audit down');

    const user = ctx.db.state.users[0];
    expect(user.activatedAt).toBeNull();
    expect(user.mfaEnrolledAt).toBeNull();
    expect(ctx.db.state.invitations[0].usedAt).toBeNull();
    expect(ctx.db.state.grants).toHaveLength(0);
    expect(ctx.db.state.codes).toHaveLength(0);

    failOn = null; // the same link still works afterwards
    await expect(ctx.core.complete({ token: ctx.invite.token, code: codeFor(ctx.secret, T0) })).resolves.toMatchObject({ next: 'LOGIN' });
  });

  test('a wrong code changes nothing and the link stays usable', async () => {
    const ctx = await invitedAndEnrolling();
    const good = codeFor(ctx.secret, T0);
    await expect(ctx.core.complete({ token: ctx.invite.token, code: good === '000000' ? '000001' : '000000' })).rejects.toMatchObject({ status: 401, code: 'INVALID_MFA_CODE' });
    expect(ctx.db.state.users[0].activatedAt).toBeNull();
    await expect(ctx.core.complete({ token: ctx.invite.token, code: good })).resolves.toMatchObject({ next: 'LOGIN' });
  });

  test('single use: the link is dead after completion, and two simultaneous completions yield exactly one account activation', async () => {
    const ctx = await invitedAndEnrolling();
    const code = codeFor(ctx.secret, T0);
    const settled = await Promise.allSettled([ctx.core.complete({ token: ctx.invite.token, code }), ctx.core.complete({ token: ctx.invite.token, code })]);
    expect(settled.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(ctx.db.state.grants).toHaveLength(2);
    await expect(ctx.core.inspect({ token: ctx.invite.token })).rejects.toMatchObject({ code: 'INVITATION_INVALID' });
    await expect(ctx.core.setPassword({ token: ctx.invite.token, password: 'Another#Strong#Phrase9' })).rejects.toMatchObject({ code: 'INVITATION_INVALID' });
  });
});

describe('reissue', () => {
  test('the old link dies at once, the new one carries the same roles, and an audit event is written', async () => {
    const ctx = build();
    const first = await ctx.core.createInvitation({ name: 'A', email: 'a@x.ng', roles: ['OPERATIONS', 'SUPPORT'], createdBy: 1, actor: cliActor });
    ctx.nowRef.value = new Date(T0.getTime() + 60 * 60 * 1000);
    const second = await ctx.core.reissueInvitation({ email: 'A@x.ng', createdBy: 2, actor: cliActor, via: 'cli:reissue' });

    await expect(ctx.core.inspect({ token: first.token })).rejects.toMatchObject({ code: 'INVITATION_INVALID' });
    await expect(ctx.core.inspect({ token: second.token })).resolves.toMatchObject({ step: 'PASSWORD' });
    expect(ctx.db.state.invitations).toHaveLength(2);
    expect(ctx.db.state.invitations.filter((i) => !i.usedAt && !i.revokedAt)).toHaveLength(1);
    expect(ctx.db.state.invitations[1]).toMatchObject({ roles: ['OPERATIONS', 'SUPPORT'], createdBy: 2 });
    expect(ctx.events.at(-1).event).toMatchObject({ action: 'admin.invitation.reissued', after: { via: 'cli:reissue' } });
  });

  test('a reissue resets the progress: the new link starts at the password step', async () => {
    const ctx = await invitedAndEnrolling();
    const second = await ctx.core.reissueInvitation({ email: 'amina@manzu.ng', actor: cliActor });
    expect((await ctx.core.inspect({ token: second.token })).step).toBe('PASSWORD');
  });

  test('refuses unknown, active and disabled accounts', async () => {
    const ctx = build();
    await expect(ctx.core.reissueInvitation({ email: 'nobody@x.ng', actor: cliActor })).rejects.toMatchObject({ status: 404 });
    await ctx.core.createInvitation({ name: 'A', email: 'a@x.ng', roles: ['SUPPORT'], actor: cliActor });
    ctx.db.state.users[0].activatedAt = new Date();
    await expect(ctx.core.reissueInvitation({ email: 'a@x.ng', actor: cliActor })).rejects.toMatchObject({ status: 409 });
    ctx.db.state.users[0].activatedAt = null;
    ctx.db.state.users[0].disabledAt = new Date();
    await expect(ctx.core.reissueInvitation({ email: 'a@x.ng', actor: cliActor })).rejects.toMatchObject({ status: 404 });
  });
});

describe('enrolment link for an existing admin (ENROL)', () => {
  function legacyAdmin(ctx, extra = {}) {
    ctx.db.state.users.push({ id: 50, email: 'owner@manzu.ng', name: 'Owner', password: 'legacy', passwordHashVersion: 1, role: 'SUPER_ADMIN', disabledAt: null, activatedAt: new Date('2025-07-21'), mfaSecretEnc: null, mfaEnrolledAt: null, mfaLastStep: null, recoveryReviewPending: false, ...extra });
    ctx.db.state.nextId = 100;
  }

  test('issues a 30-minute link, audits it as critical, and the flow ends sessions but changes no grants or state', async () => {
    const ctx = build();
    legacyAdmin(ctx);
    const link = await ctx.core.issueEnrolmentLink({ email: 'owner@manzu.ng', actor: cliActor });
    expect(link.expiresAt).toEqual(new Date(T0.getTime() + ENROL_TTL_MS));
    expect(ctx.events[0].event).toMatchObject({ action: 'admin.enrolment_link.issued', severity: 'critical', entityId: 50 });

    expect(await ctx.core.inspect({ token: link.token })).toMatchObject({ purpose: 'ENROL', step: 'PASSWORD' });
    await ctx.core.setPassword({ token: link.token, password: 'Xk9#mQ2vLp8wZr4T' });
    expect(ctx.passwordService.setPassword).toHaveBeenCalledWith(expect.objectContaining({ adminId: 50, revokeSessions: true }));

    const { secret } = await ctx.core.beginMfa({ token: link.token });
    const result = await ctx.core.complete({ token: link.token, code: codeFor(secret, T0) });
    expect(result.recoveryCodes).toHaveLength(10);
    expect(ctx.db.state.users.find((u) => u.id === 50).mfaEnrolledAt).toEqual(T0);
    expect(ctx.db.state.grants).toHaveLength(0);
    expect(ctx.events.some((e) => e.event.action === 'admin.activated')).toBe(false);
    await expect(ctx.core.inspect({ token: link.token })).rejects.toMatchObject({ code: 'INVITATION_INVALID' });
  });

  test('refuses an admin who already has MFA (that is a reset), an INVITED account, a disabled one and an unknown one', async () => {
    const enrolled = build(); legacyAdmin(enrolled, { mfaEnrolledAt: new Date() });
    await expect(enrolled.core.issueEnrolmentLink({ email: 'owner@manzu.ng', actor: cliActor })).rejects.toMatchObject({ code: 'MFA_ALREADY_ENROLLED' });
    const invited = build(); legacyAdmin(invited, { activatedAt: null });
    await expect(invited.core.issueEnrolmentLink({ email: 'owner@manzu.ng', actor: cliActor })).rejects.toMatchObject({ status: 409 });
    const disabled = build(); legacyAdmin(disabled, { disabledAt: new Date() });
    await expect(disabled.core.issueEnrolmentLink({ email: 'owner@manzu.ng', actor: cliActor })).rejects.toMatchObject({ status: 404 });
    await expect(build().core.issueEnrolmentLink({ email: 'x@x.ng', actor: cliActor })).rejects.toMatchObject({ status: 404 });
  });

  test('a new enrolment link revokes the previous live one', async () => {
    const ctx = build(); legacyAdmin(ctx);
    const first = await ctx.core.issueEnrolmentLink({ email: 'owner@manzu.ng', actor: cliActor });
    const second = await ctx.core.issueEnrolmentLink({ email: 'owner@manzu.ng', actor: cliActor });
    await expect(ctx.core.inspect({ token: first.token })).rejects.toMatchObject({ code: 'INVITATION_INVALID' });
    await expect(ctx.core.inspect({ token: second.token })).resolves.toMatchObject({ purpose: 'ENROL' });
  });
});

describe('MFA reset and recovery link (owner-recover-super)', () => {
  function enrolledAdmin(ctx, extra = {}) {
    ctx.db.state.users.push({ id: 50, email: 'owner@manzu.ng', name: 'Owner', password: 'pw-hash', passwordHashVersion: 2, role: 'SUPER_ADMIN', tokenVersion: 3, disabledAt: null, activatedAt: new Date('2025-07-21'), mfaSecretEnc: 'v1.old.secret', mfaEnrolledAt: new Date('2026-12-01'), mfaLastStep: 99, recoveryReviewPending: true, ...extra });
    ctx.db.state.codes.push({ id: 900, adminId: 50, codeHash: 'h1', usedAt: null }, { id: 901, adminId: 50, codeHash: 'h2', usedAt: null });
    ctx.db.state.refresh.push({ id: 910, adminId: 50, revokedAt: null }, { id: 911, adminId: 50, revokedAt: null }, { id: 912, adminId: 50, revokedAt: new Date('2026-01-01') });
    ctx.db.state.nextId = 1000;
  }

  test('destroys the secret and recovery codes, ends EVERY session, bumps tokenVersion and issues a 30-minute link - audited as critical', async () => {
    const ctx = build();
    enrolledAdmin(ctx);
    const result = await ctx.core.resetMfaAndIssueLink({ email: 'OWNER@manzu.ng', actor: cliActor });

    const user = ctx.db.state.users[0];
    expect(user).toMatchObject({ mfaSecretEnc: null, mfaEnrolledAt: null, mfaLastStep: null, recoveryReviewPending: false, tokenVersion: 4 });
    expect(user.password).toBe('pw-hash'); // the old password is not touched here; the link forces a new one
    expect(ctx.db.state.codes).toHaveLength(0);
    expect(ctx.db.state.refresh.filter((r) => !r.revokedAt)).toHaveLength(0);
    expect(result.expiresAt).toEqual(new Date(T0.getTime() + ENROL_TTL_MS));

    expect(ctx.events).toHaveLength(1);
    expect(ctx.events[0].event).toMatchObject({ action: 'auth.mfa.reset', severity: 'critical', entityId: 50, after: { via: 'cli:recover', hadMfa: true } });
    expect(ctx.events[0].actor).toBe(cliActor);
    expect(JSON.stringify(ctx.events)).not.toContain(result.token);
  });

  test('the issued link walks a brand-new password and a brand-new authenticator, and the old challenge/sessions cannot return', async () => {
    const ctx = build();
    enrolledAdmin(ctx);
    const link = await ctx.core.resetMfaAndIssueLink({ email: 'owner@manzu.ng', actor: cliActor });
    expect(await ctx.core.inspect({ token: link.token })).toMatchObject({ purpose: 'ENROL', step: 'PASSWORD' });
    await ctx.core.setPassword({ token: link.token, password: 'Xk9#mQ2vLp8wZr4T' });
    const { secret } = await ctx.core.beginMfa({ token: link.token });
    const done = await ctx.core.complete({ token: link.token, code: codeFor(secret, T0) });
    expect(done.recoveryCodes).toHaveLength(10);
    expect(ctx.db.state.users[0].mfaEnrolledAt).toEqual(T0);
    expect(ctx.db.state.users[0].tokenVersion).toBe(4);
  });

  test('a previous live link is revoked, so only the new one works', async () => {
    const ctx = build();
    enrolledAdmin(ctx, { mfaEnrolledAt: null, mfaSecretEnc: null });
    const first = await ctx.core.issueEnrolmentLink({ email: 'owner@manzu.ng', actor: cliActor });
    const second = await ctx.core.resetMfaAndIssueLink({ email: 'owner@manzu.ng', actor: cliActor });
    await expect(ctx.core.inspect({ token: first.token })).rejects.toMatchObject({ code: 'INVITATION_INVALID' });
    await expect(ctx.core.inspect({ token: second.token })).resolves.toMatchObject({ purpose: 'ENROL' });
  });

  test('records hadMfa:false when there was nothing to reset (a recovery for an account that never enrolled)', async () => {
    const ctx = build();
    enrolledAdmin(ctx, { mfaEnrolledAt: null, mfaSecretEnc: null });
    await ctx.core.resetMfaAndIssueLink({ email: 'owner@manzu.ng', actor: cliActor });
    expect(ctx.events[0].event.after.hadMfa).toBe(false);
  });

  test('fail-closed: if the audit write fails NOTHING changes (MFA, codes, sessions, version, link)', async () => {
    const ctx = build({ recordImpl: async () => { throw new Error('audit down'); } });
    enrolledAdmin(ctx);
    await expect(ctx.core.resetMfaAndIssueLink({ email: 'owner@manzu.ng', actor: cliActor })).rejects.toThrow('audit down');
    const user = ctx.db.state.users[0];
    expect(user).toMatchObject({ mfaSecretEnc: 'v1.old.secret', tokenVersion: 3, recoveryReviewPending: true });
    expect(user.mfaEnrolledAt).toBeInstanceOf(Date);
    expect(ctx.db.state.codes).toHaveLength(2);
    expect(ctx.db.state.refresh.filter((r) => !r.revokedAt)).toHaveLength(2);
    expect(ctx.db.state.invitations).toHaveLength(0);
  });

  test('refuses unknown, disabled and INVITED accounts', async () => {
    const unknown = build();
    await expect(unknown.core.resetMfaAndIssueLink({ email: 'x@x.ng', actor: cliActor })).rejects.toMatchObject({ status: 404 });
    const disabled = build(); enrolledAdmin(disabled, { disabledAt: new Date() });
    await expect(disabled.core.resetMfaAndIssueLink({ email: 'owner@manzu.ng', actor: cliActor })).rejects.toMatchObject({ status: 404 });
    const invited = build(); enrolledAdmin(invited, { activatedAt: null });
    await expect(invited.core.resetMfaAndIssueLink({ email: 'owner@manzu.ng', actor: cliActor })).rejects.toMatchObject({ status: 409 });
  });
});
