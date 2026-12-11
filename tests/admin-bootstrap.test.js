const bootstrap = require('../src/core/auth/admin-bootstrap');

const ACTIVE = new Date('2025-07-21');

// Fake that evaluates exactly the filters bootstrap uses, with real rollback for adopt.
function fakeDb({ admins = [] } = {}) {
  const state = { admins: admins.map((a) => ({ activatedAt: ACTIVE, disabledAt: null, grants: [], ...a, grants: (a.grants || []).map((g) => ({ ...g })) })), grants: [], events: [] };
  const hasSuperGrant = (a) => a.grants.some((g) => g.role === 'SUPER_ADMIN' && !g.revokedAt);
  const view = (a) => ({ ...a, AdminRoleGrants: a.grants });
  const db = {
    _state: state,
    failAudit: false,
    adminUser: {
      findMany: async ({ where }) => state.admins.filter((a) => {
        if (where.disabledAt === null && a.disabledAt) return false;
        if (where.activatedAt === null) return a.activatedAt == null && a.role === where.role;
        if (where.activatedAt && 'not' in where.activatedAt && a.activatedAt == null) return false;
        return a.role === 'SUPER_ADMIN' || hasSuperGrant(a);
      }).map(view),
      findUnique: async ({ where }) => { const found = state.admins.find((a) => a.email === where.email); return found ? view(found) : null; },
    },
    adminRoleGrant: { create: async ({ data }) => { state.admins.find((a) => a.id === data.adminId).grants.push({ role: data.role, revokedAt: null }); state.grants.push(data); return data; } },
    auditEvent: { create: async ({ data }) => { if (db.failAudit) throw new Error('audit write failed'); state.events.push(data); return data; } },
    $transaction: async (fn) => {
      const snapshot = JSON.stringify(state);
      try { return await fn(db); } catch (err) { Object.assign(state, JSON.parse(snapshot)); throw err; }
    },
  };
  return db;
}

const legacySuper = { id: 1, email: 'owner@manzu.ng', name: 'Owner', role: 'SUPER_ADMIN' };
const invitedSuper = { id: 2, email: 'new@manzu.ng', name: 'New', role: 'SUPER_ADMIN', activatedAt: null };

describe('validateIdentity', () => {
  test('normalises and accepts', () => {
    expect(bootstrap.validateIdentity({ name: ' Yusuf ', email: ' Y@Manzu.NG ' })).toEqual({ name: 'Yusuf', email: 'y@manzu.ng' });
  });
  test.each([[{ name: '', email: 'a@b.co' }, 'INVALID_NAME'], [{ name: 'A', email: 'nope' }, 'INVALID_EMAIL']])('rejects %j', (input, code) => {
    expect(() => bootstrap.validateIdentity(input)).toThrow(expect.objectContaining({ code }));
  });
  test('there is no password path left in the bootstrap module', () => {
    expect(bootstrap.createSuperAdmin).toBeUndefined();
    expect(bootstrap.validateNewAdmin).toBeUndefined();
  });
});

describe('planBootstrap', () => {
  test('first run, nobody exists: create, no operator proof needed', async () => {
    expect(await bootstrap.planBootstrap(fakeDb())).toEqual({ mode: 'create', operatorRequired: false });
  });

  test('an active SUPER_ADMIN exists: refuses, unless --additional, which needs the operator proof', async () => {
    const db = fakeDb({ admins: [legacySuper] });
    await expect(bootstrap.planBootstrap(db)).rejects.toMatchObject({ code: 'SUPER_ADMIN_EXISTS' });
    expect(await bootstrap.planBootstrap(db, { additional: true })).toEqual({ mode: 'create', operatorRequired: true });
  });

  test('a disabled SUPER_ADMIN does not block, and does not count as an operator', async () => {
    const db = fakeDb({ admins: [{ ...legacySuper, disabledAt: new Date() }] });
    expect(await bootstrap.planBootstrap(db)).toEqual({ mode: 'create', operatorRequired: false });
  });

  test('an INVITED SUPER_ADMIN is not active, but a second bootstrap is refused until it is reissued or finished', async () => {
    const db = fakeDb({ admins: [invitedSuper] });
    await expect(bootstrap.planBootstrap(db)).rejects.toMatchObject({ code: 'INVITATION_PENDING' });
    await expect(bootstrap.planBootstrap(db, { additional: true })).rejects.toMatchObject({ code: 'INVITATION_PENDING' });
    expect(await bootstrap.planBootstrap(db, { reissueEmail: 'NEW@manzu.ng' })).toEqual({ mode: 'reissue', email: 'new@manzu.ng', operatorRequired: false });
  });

  test('reissue needs operator proof when an active SUPER_ADMIN exists, and only works for pending accounts', async () => {
    const db = fakeDb({ admins: [legacySuper, invitedSuper] });
    expect(await bootstrap.planBootstrap(db, { reissueEmail: 'new@manzu.ng' })).toMatchObject({ mode: 'reissue', operatorRequired: true });
    await expect(bootstrap.planBootstrap(db, { reissueEmail: 'owner@manzu.ng' })).rejects.toMatchObject({ code: 'NOT_PENDING' });
    await expect(bootstrap.planBootstrap(db, { reissueEmail: 'nobody@manzu.ng' })).rejects.toMatchObject({ code: 'NOT_PENDING' });
  });
});

describe('verifyOperator (an MFA code, never a password)', () => {
  const mfa = (ok) => ({ verifyCode: jest.fn(async () => ({ ok })) });

  test('accepts an active SUPER_ADMIN whose code verifies, attributing the check to the CLI user', async () => {
    const db = fakeDb({ admins: [legacySuper] });
    const service = mfa(true);
    expect(await bootstrap.verifyOperator(db, { email: 'OWNER@manzu.ng', code: '123456', mfa: service, osUser: 'yusuf' })).toEqual({ id: 1, email: 'owner@manzu.ng' });
    expect(service.verifyCode).toHaveBeenCalledWith({ adminId: 1, code: '123456', actor: expect.objectContaining({ label: 'cli:yusuf' }) });
  });

  test('rejects a wrong code, an unknown email, and an INVITED or disabled admin without calling MFA for them', async () => {
    const db = fakeDb({ admins: [legacySuper, invitedSuper, { id: 3, email: 'off@manzu.ng', role: 'SUPER_ADMIN', disabledAt: new Date() }] });
    expect(await bootstrap.verifyOperator(db, { email: 'owner@manzu.ng', code: '000000', mfa: mfa(false), osUser: 'u' })).toBeNull();
    const service = mfa(true);
    for (const email of ['x@manzu.ng', 'new@manzu.ng', 'off@manzu.ng']) {
      expect(await bootstrap.verifyOperator(db, { email, code: '123456', mfa: service, osUser: 'u' })).toBeNull();
    }
    expect(service.verifyCode).not.toHaveBeenCalled();
  });
});

describe('assertActiveSuperAdmin (owner-recover-super is for SUPER_ADMINs only)', () => {
  test('accepts an active SUPER_ADMIN (case-insensitive)', async () => {
    expect(await bootstrap.assertActiveSuperAdmin(fakeDb({ admins: [legacySuper] }), 'OWNER@manzu.ng')).toMatchObject({ id: 1, email: 'owner@manzu.ng' });
  });

  test.each([
    ['unknown email', []],
    ['a disabled SUPER_ADMIN', [{ ...legacySuper, disabledAt: new Date() }]],
    ['an INVITED SUPER_ADMIN', [invitedSuper]],
  ])('refuses %s', async (_label, admins) => {
    await expect(bootstrap.assertActiveSuperAdmin(fakeDb({ admins }), 'owner@manzu.ng')).rejects.toMatchObject({ code: 'NOT_SUPER_ADMIN' });
  });
});

describe('adoptLegacySuperAdmin', () => {
  test('grants SUPER_ADMIN to a legacy SUPER_ADMIN row and audits it', async () => {
    const db = fakeDb({ admins: [legacySuper] });
    await bootstrap.adoptLegacySuperAdmin(db, { email: 'OWNER@manzu.ng', osUser: 'yusuf' });
    expect(db._state.grants).toEqual([{ adminId: 1, role: 'SUPER_ADMIN', grantedBy: null }]);
    expect(db._state.events[0]).toMatchObject({ action: 'admin.role.granted', actorLabel: 'cli:yusuf' });
    expect(db._state.events[0].after.via).toBe('cli:adopt');
  });

  test.each([
    ['unknown email', [], 'NOT_FOUND'],
    ['disabled admin', [{ ...legacySuper, disabledAt: new Date() }], 'DISABLED'],
    ['legacy non-super row', [{ ...legacySuper, role: 'ADMIN' }], 'NOT_LEGACY_SUPER'],
    ['already granted', [{ ...legacySuper, grants: [{ role: 'SUPER_ADMIN', revokedAt: null }] }], 'ALREADY_GRANTED'],
  ])('refuses %s', async (_label, admins, code) => {
    const db = fakeDb({ admins });
    await expect(bootstrap.adoptLegacySuperAdmin(db, { email: 'owner@manzu.ng', osUser: 'u' })).rejects.toMatchObject({ code });
    expect(db._state.events).toHaveLength(0);
  });

  test('fail-closed: audit failure rolls the grant back', async () => {
    const db = fakeDb({ admins: [legacySuper] });
    db.failAudit = true;
    await expect(bootstrap.adoptLegacySuperAdmin(db, { email: 'owner@manzu.ng', osUser: 'u' })).rejects.toThrow('audit write failed');
    expect(db._state.grants).toHaveLength(0);
  });
});
