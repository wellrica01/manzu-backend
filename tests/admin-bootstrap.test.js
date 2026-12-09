const bootstrap = require('../src/core/auth/admin-bootstrap');

// In-memory fake with real rollback semantics, so "fail-closed" is proven, not assumed.
function fakeDb({ admins = [] } = {}) {
  const state = { admins: admins.map((a) => ({ ...a, grants: (a.grants || []).map((g) => ({ ...g })) })), grants: [], events: [], nextId: 100 };

  const isActiveSuper = (a) => !a.disabledAt && (a.role === 'SUPER_ADMIN' || a.grants.some((g) => g.role === 'SUPER_ADMIN' && !g.revokedAt));
  const view = (a) => ({ ...a, AdminRoleGrants: a.grants });

  const db = {
    _state: state,
    failAudit: false,
    adminUser: {
      findMany: async () => state.admins.filter(isActiveSuper).map(view),
      findUnique: async ({ where }) => {
        const found = state.admins.find((a) => a.email === where.email);
        return found ? view(found) : null;
      },
      create: async ({ data }) => {
        const row = { id: state.nextId++, disabledAt: null, grants: [], ...data };
        state.admins.push(row);
        return { id: row.id, email: row.email, name: row.name };
      },
    },
    adminRoleGrant: {
      create: async ({ data }) => {
        const owner = state.admins.find((a) => a.id === data.adminId);
        owner.grants.push({ role: data.role, revokedAt: null });
        state.grants.push(data);
        return data;
      },
    },
    auditEvent: {
      create: async ({ data }) => {
        if (db.failAudit) throw new Error('audit write failed');
        state.events.push(data);
        return data;
      },
    },
    $transaction: async (fn) => {
      const snapshot = JSON.stringify(state);
      try {
        return await fn(db);
      } catch (err) {
        const restored = JSON.parse(snapshot);
        Object.assign(state, restored);
        throw err;
      }
    },
  };
  return db;
}

const legacySuper = { id: 1, email: 'owner@manzu.ng', name: 'Owner', role: 'SUPER_ADMIN', password: 'hash', disabledAt: null };

describe('validateNewAdmin', () => {
  test('normalises and accepts valid input', () => {
    expect(bootstrap.validateNewAdmin({ name: ' Yusuf ', email: ' Y@Manzu.NG ', password: 'a-long-enough-pass' })).toEqual({ name: 'Yusuf', email: 'y@manzu.ng' });
  });
  test.each([
    [{ name: '', email: 'a@b.co', password: 'a-long-enough-pass' }, 'INVALID_NAME'],
    [{ name: 'A', email: 'nope', password: 'a-long-enough-pass' }, 'INVALID_EMAIL'],
    [{ name: 'A', email: 'a@b.co', password: 'short' }, 'WEAK_PASSWORD'],
  ])('rejects %j', (input, code) => {
    expect(() => bootstrap.validateNewAdmin(input)).toThrow(expect.objectContaining({ code }));
  });
});

describe('createSuperAdmin', () => {
  const input = { name: 'Owner', email: 'owner@manzu.ng', passwordHash: 'bcrypt-hash-value', osUser: 'yusuf' };

  test('first SUPER_ADMIN: creates admin, grant and two audit events attributed to the CLI user', async () => {
    const db = fakeDb();
    const admin = await bootstrap.createSuperAdmin(db, input);

    expect(admin.email).toBe('owner@manzu.ng');
    expect(db._state.grants).toEqual([{ adminId: admin.id, role: 'SUPER_ADMIN', grantedBy: null }]);
    expect(db._state.events.map((e) => e.action)).toEqual(['admin.created', 'admin.role.granted']);
    for (const event of db._state.events) {
      expect(event.actorType).toBe('system');
      expect(event.actorLabel).toBe('cli:yusuf');
      expect(event.severity).toBe('critical');
      expect(event.visibility).toBe('admin');
      expect(event.pharmacyId).toBeNull();
    }
  });

  test('never writes the password or its hash into audit events', async () => {
    const db = fakeDb();
    await bootstrap.createSuperAdmin(db, input);
    const dump = JSON.stringify(db._state.events);
    expect(dump).not.toContain('bcrypt-hash-value');
    expect(dump).not.toMatch(/password/i);
  });

  test('refuses when an active SUPER_ADMIN exists and changes nothing', async () => {
    const db = fakeDb({ admins: [legacySuper] });
    await expect(bootstrap.createSuperAdmin(db, input)).rejects.toMatchObject({ code: 'SUPER_ADMIN_EXISTS' });
    expect(db._state.admins).toHaveLength(1);
    expect(db._state.events).toHaveLength(0);
  });

  test('--additional is allowed when a SUPER_ADMIN exists', async () => {
    const db = fakeDb({ admins: [legacySuper] });
    await bootstrap.createSuperAdmin(db, { ...input, email: 'second@manzu.ng', additional: true });
    expect(db._state.admins).toHaveLength(2);
    expect(db._state.events[0].after.via).toBe('cli:additional');
  });

  test('a disabled SUPER_ADMIN does not block bootstrap', async () => {
    const db = fakeDb({ admins: [{ ...legacySuper, disabledAt: new Date() }] });
    await expect(bootstrap.createSuperAdmin(db, { ...input, email: 'new@manzu.ng' })).resolves.toBeDefined();
  });

  test('refuses a duplicate email', async () => {
    const db = fakeDb({ admins: [{ ...legacySuper, role: 'ADMIN' }] });
    await expect(bootstrap.createSuperAdmin(db, input)).rejects.toMatchObject({ code: 'EMAIL_TAKEN' });
  });

  test('fail-closed: if the audit write fails, the admin and grant roll back', async () => {
    const db = fakeDb();
    db.failAudit = true;
    await expect(bootstrap.createSuperAdmin(db, input)).rejects.toThrow('audit write failed');
    expect(db._state.admins).toHaveLength(0);
    expect(db._state.grants).toHaveLength(0);
  });
});

describe('adoptLegacySuperAdmin', () => {
  test('grants SUPER_ADMIN to a legacy SUPER_ADMIN row and audits it', async () => {
    const db = fakeDb({ admins: [legacySuper] });
    await bootstrap.adoptLegacySuperAdmin(db, { email: 'OWNER@manzu.ng', osUser: 'yusuf' });
    expect(db._state.grants).toEqual([{ adminId: 1, role: 'SUPER_ADMIN', grantedBy: null }]);
    expect(db._state.events).toHaveLength(1);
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

describe('verifyOperator', () => {
  const compare = async (plain, hash) => plain === 'right' && hash === 'hash';

  test('accepts an active SUPER_ADMIN with the right password', async () => {
    const db = fakeDb({ admins: [legacySuper] });
    expect(await bootstrap.verifyOperator(db, { email: 'owner@manzu.ng', password: 'right', compare })).toEqual({ id: 1, email: 'owner@manzu.ng' });
  });
  test('rejects a wrong password and an unknown email', async () => {
    const db = fakeDb({ admins: [legacySuper] });
    expect(await bootstrap.verifyOperator(db, { email: 'owner@manzu.ng', password: 'wrong', compare })).toBeNull();
    expect(await bootstrap.verifyOperator(db, { email: 'x@manzu.ng', password: 'right', compare })).toBeNull();
  });
});