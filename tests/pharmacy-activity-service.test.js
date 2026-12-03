// tests/pharmacy-activity-service.test.js
// P-11 step 4: service-level invariants. No Express, no Prisma.
// - buildWhere scopes actorId correctly per capability
// - cursor round-trips and rejects garbage
// - category mapping matches the explicit-prefix table
// - every ACTIONS key has a ACTION_META entry (the require-time assertion,
//   re-checked here so a regression is a test failure, not a process crash)

const { ACTIONS } = require('../src/core/audit/catalogue');
const { _internal, listActivity } = require('../src/domains/pharmacy/activity/pharmacy-activity.service');
const { categoryOf, prefixesForCategory, encodeCursor, decodeCursor, buildWhere, ACTION_META } = _internal;

describe('buildWhere — capability scoping', () => {
  test('manager with activity.view: honours caller-supplied actorId', () => {
    const where = buildWhere({
      actor: { id: 42, role: 'MANAGER' },
      pharmacyId: 7,
      actorFilter: '99',
    });
    expect(where.actorId).toBe('99');
    expect(where.pharmacyId).toBe(7);
    expect(where.visibility).toEqual({ in: ['pharmacy', 'both'] });
  });

  test('manager with activity.view: no actorFilter -> no actorId constraint', () => {
    const where = buildWhere({
      actor: { id: 42, role: 'MANAGER' },
      pharmacyId: 7,
    });
    expect(where.actorId).toBeUndefined();
  });

  test('self.activity (STAFF): ignores caller-supplied actorId, forces self', () => {
    const where = buildWhere({
      actor: { id: 42, role: 'STAFF' },
      pharmacyId: 7,
      actorFilter: '99', // must be discarded
    });
    expect(where.actorId).toBe('42');
  });

  test('self.activity (PHARMACIST): still forces self', () => {
    const where = buildWhere({
      actor: { id: 42, role: 'PHARMACIST' },
      pharmacyId: 7,
      actorFilter: '99',
    });
    expect(where.actorId).toBe('42');
  });
});

describe('buildWhere — category filter', () => {
  test('single-prefix category uses startsWith', () => {
    // inventory has two prefixes: 'inventory.' and 'STOCK_' -> OR
    const where = buildWhere({ actor: { id: 1, role: 'MANAGER' }, pharmacyId: 7, category: 'inventory' });
    expect(where.OR).toHaveLength(2);
    expect(where.OR.map((o) => o.action.startsWith)).toEqual(
      expect.arrayContaining(['inventory.', 'STOCK_'])
    );
  });

  test('money category expands BANK_ and PAYOUT_ (the fix from step 2)', () => {
    const where = buildWhere({ actor: { id: 1, role: 'MANAGER' }, pharmacyId: 7, category: 'money' });
    expect(where.OR).toHaveLength(3);
    const prefixes = where.OR.map((o) => o.action.startsWith);
    expect(prefixes).toEqual(expect.arrayContaining(['pos.', 'BANK_', 'PAYOUT_']));
  });
});

describe('categoryOf', () => {
  test.each([
    ['pos.sale.created', 'money'],
    ['BANK_CHANGE_REQUESTED', 'money'],
    ['PAYOUT_HELD', 'money'],
    ['inventory.adjusted', 'inventory'],
    ['STOCK_UPDATED', 'inventory'],
    ['auth.login', 'access'],
    ['auth.role.changed', 'team'],
    ['device.approved', 'access'],
    ['ORDER_CREATED', 'orders'],
    ['security.capability.denied', 'security'],
    ['alert.delivery.failed', 'security'],
    ['unknown.thing', 'other'],
  ])('%s -> %s', (action, expected) => {
    expect(categoryOf(action)).toBe(expected);
  });
});

describe('cursor', () => {
  test('round-trips (occurredAt, id)', () => {
    const row = { occurredAt: new Date('2026-12-03T15:00:00.000Z'), id: BigInt(12345) };
    const enc = encodeCursor(row);
    const dec = decodeCursor(enc);
    expect(dec.occurredAt.toISOString()).toBe(row.occurredAt.toISOString());
    expect(dec.id).toBe(row.id);
  });

  test('rejects garbage', () => {
    expect(decodeCursor('not-base64url')).toBeNull();
    expect(decodeCursor(Buffer.from('garbage').toString('base64url'))).toBeNull();
  });
});

describe('ACTION_META completeness (the require-time assertion, re-checked)', () => {
  test('every catalogue action has a meta row', () => {
    const missing = Object.keys(ACTIONS).filter((k) => !ACTION_META[k]);
    expect(missing).toEqual([]);
  });

  test('every meta row has a category and a summary function', () => {
    for (const [key, meta] of Object.entries(ACTION_META)) {
      expect(typeof meta.category).toBe('string');
      expect(typeof meta.s).toBe('function');
      expect(['info', 'warning', 'critical']).toContain(meta.severity);
    }
  });
});