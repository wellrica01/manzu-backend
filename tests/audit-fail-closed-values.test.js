const { ACTIONS, FAIL_CLOSED, isFailClosed } = require('../src/core/audit/catalogue');

describe('fail-closed resolves by action value as well as name', () => {
  test('every FAIL_CLOSED name is fail-closed under both its name and its value', () => {
    for (const name of FAIL_CLOSED) {
      expect(ACTIONS[name]).toBeDefined();
      expect(isFailClosed(name)).toBe(true);
      expect(isFailClosed(ACTIONS[name])).toBe(true);
    }
  });

  test('dotted actions that were silently best-effort are now fail-closed', () => {
    for (const value of ['stepup.granted', 'security.capability.denied', 'flag.changed', 'auth.login', 'device.revoked', 'admin.created', 'admin.role.granted']) {
      expect(isFailClosed(value)).toBe(true);
    }
  });

  test('best-effort actions stay best-effort', () => {
    expect(isFailClosed('alert.delivery.failed')).toBe(false);
    expect(isFailClosed('order.contact.revealed')).toBe(false);
    expect(isFailClosed('not.an.action')).toBe(false);
  });
});