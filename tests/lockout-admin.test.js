const { computeLockout, isLocked, ADMIN_SCHEDULE, INDEFINITE } = require('../src/core/auth/lockout');

const now = new Date('2026-12-10T09:00:00Z');

describe('admin lockout schedule (Doc 3 4.4)', () => {
  test('below five failures: not locked', () => {
    expect(computeLockout(4, now, ADMIN_SCHEDULE)).toMatchObject({ lockedUntil: null, shouldAlert: false });
  });
  test('five failures lock for 15 minutes', () => {
    const r = computeLockout(5, now, ADMIN_SCHEDULE);
    expect(r.lockedUntil.getTime() - now.getTime()).toBe(15 * 60 * 1000);
    expect(r.indefinite).toBe(false);
  });
  test('ten failures lock until a SUPER_ADMIN unlocks, with an alert', () => {
    const r = computeLockout(10, now, ADMIN_SCHEDULE);
    expect(r.lockedUntil).toBe(INDEFINITE);
    expect(r.indefinite).toBe(true);
    expect(r.shouldAlert).toBe(true);
    expect(isLocked(r.lockedUntil, new Date('2030-01-01'))).toBe(true);
  });
  test('the pharmacy default schedule is unchanged', () => {
    expect(computeLockout(5, now).minutes).toBe(1);
    expect(computeLockout(8, now).minutes).toBe(15);
    expect(computeLockout(12, now).shouldAlert).toBe(true);
  });
});