const jwt = require('jsonwebtoken');
const { createAdminSessionCore } = require('../src/domains/auth/admin/admin-session.core');

const SECRET = 'test-admin-secret';
const MIN = 60 * 1000;
const HOUR = 60 * MIN;

// In-memory repository with the same contract as admin-session.repository.js.
function fakeRepo(admins) {
  const rows = [];
  let id = 1;
  const adminById = (adminId) => admins.find((a) => a.id === adminId);
  const repo = {
    rows,
    async createRefreshToken({ userId, familyId, tokenHash, expiresAt, deviceInfo, deviceId, ip }) {
      const now = new Date();
      const row = { id: id++, adminId: userId, familyId, tokenHash, expiresAt, revokedAt: null, rotatedAt: null, deviceInfo, deviceId, lastIp: ip, familyStartedAt: now, lastSeenAt: now, createdAt: now };
      rows.push(row);
      return row;
    },
    async findRefreshTokenByHash(tokenHash) {
      const row = rows.find((r) => r.tokenHash === tokenHash);
      return row ? { ...row, AdminUser: adminById(row.adminId) } : null;
    },
    async rotateRefreshToken(oldRow, { tokenHash, expiresAt, deviceInfo, deviceId, ip }) {
      const live = rows.find((r) => r.id === oldRow.id);
      if (live.revokedAt || live.rotatedAt) return false;
      live.revokedAt = live.rotatedAt = new Date();
      const now = new Date();
      rows.push({ id: id++, adminId: oldRow.adminId, familyId: oldRow.familyId, tokenHash, expiresAt, revokedAt: null, rotatedAt: null, deviceInfo, deviceId, lastIp: ip, familyStartedAt: oldRow.familyStartedAt, lastSeenAt: now, createdAt: now });
      return true;
    },
    async revokeFamily(familyId) { rows.filter((r) => r.familyId === familyId && !r.revokedAt).forEach((r) => { r.revokedAt = new Date(); }); },
    async revokeAllForUser(adminId) { rows.filter((r) => r.adminId === adminId && !r.revokedAt).forEach((r) => { r.revokedAt = new Date(); }); },
    async revokeExtraFamilies(adminId, keep) {
      const live = rows.filter((r) => r.adminId === adminId && !r.revokedAt && r.expiresAt > new Date());
      const sorted = live.slice().sort((a, b) => b.familyStartedAt - a.familyStartedAt);
      sorted.slice(keep).forEach((r) => { r.revokedAt = new Date(); });
    },
    async touchSession(familyId) { rows.filter((r) => r.familyId === familyId && !r.revokedAt).forEach((r) => { r.lastSeenAt = new Date(); }); },
    async listLiveSessions(adminId) { return rows.filter((r) => r.adminId === adminId && !r.revokedAt); },
    async bumpTokenVersionAndRevoke(adminId) { adminById(adminId).tokenVersion += 1; await repo.revokeAllForUser(adminId); },
  };
  return repo;
}

function setup() {
  const admin = { id: 7, role: 'SUPER_ADMIN', tokenVersion: 0, disabledAt: null, lockedUntil: null };
  const repository = fakeRepo([admin]);
  const notify = jest.fn();
  const core = createAdminSessionCore({ repository, getSecret: () => SECRET, notify });
  return { admin, repository, notify, core };
}

beforeEach(() => { jest.useFakeTimers(); jest.setSystemTime(new Date('2026-12-10T09:00:00Z')); });
afterEach(() => jest.useRealTimers());

describe('access token', () => {
  test('carries the admin claims, audience and a 15 minute life', async () => {
    const { admin, core } = setup();
    const { token } = await core.startSession(admin, 'Chrome', { deviceId: 'dev-1', ip: '1.2.3.4' });
    const claims = jwt.verify(token, SECRET, { algorithms: ['HS256'] });
    expect(claims).toMatchObject({ adminId: 7, role: 'SUPER_ADMIN', tv: 0, iss: 'manzu', aud: 'admin' });
    expect(claims.sid).toEqual(expect.any(String));
    expect(claims.jti).toEqual(expect.any(String));
    expect(claims.exp - claims.iat).toBe(15 * 60);
  });

  test('is not accepted with another secret (pharmacy and admin secrets stay split)', async () => {
    const { admin, core } = setup();
    const { token } = await core.startSession(admin, 'Chrome');
    expect(() => jwt.verify(token, 'pharmacy-secret')).toThrow();
  });
});

describe('absolute lifetime', () => {
  test('refresh keeps the original 8 hour end; rotating never extends it', async () => {
    const { admin, repository, core } = setup();
    const { refreshToken } = await core.startSession(admin, 'Chrome');
    const firstEnd = repository.rows[0].expiresAt.getTime();
    expect(firstEnd - Date.now()).toBe(8 * HOUR);

    jest.advanceTimersByTime(10 * MIN);
    const next = await core.refreshSession(refreshToken, 'Chrome');
    const live = repository.rows.find((r) => !r.revokedAt);
    expect(live.expiresAt.getTime()).toBe(firstEnd);
    expect(next.refreshToken).not.toBe(refreshToken);
  });

  test('an access token issued near the end is clamped to the session end', async () => {
    const { admin, core, repository } = setup();
    let { refreshToken } = await core.startSession(admin, 'Chrome');
    // Walk to 7h55m with refreshes (each within the idle window).
    for (let i = 0; i < 31; i++) {
      jest.advanceTimersByTime(14 * MIN);
      await core.touchSession(repository.rows.find((r) => !r.revokedAt).familyId);
      ({ refreshToken } = await core.refreshSession(refreshToken, 'Chrome'));
    }
    const endMs = repository.rows.find((r) => !r.revokedAt).expiresAt.getTime();
    jest.advanceTimersByTime(endMs - Date.now() - 3 * MIN);
    await core.touchSession(repository.rows.find((r) => !r.revokedAt).familyId);
    const { token } = await core.refreshSession(refreshToken, 'Chrome');
    const claims = jwt.verify(token, SECRET);
    expect(claims.exp * 1000).toBeLessThanOrEqual(endMs);
    expect(claims.exp * 1000).toBeGreaterThan(Date.now());
  });

  test('refresh after the absolute end is refused as SESSION_REVOKED', async () => {
    const { admin, core, repository } = setup();
    let { refreshToken } = await core.startSession(admin, 'Chrome');
    for (let i = 0; i < 35; i++) {
      jest.advanceTimersByTime(14 * MIN);
      const live = repository.rows.find((r) => !r.revokedAt);
      if (live.expiresAt <= new Date()) break;
      await core.touchSession(live.familyId);
      try { ({ refreshToken } = await core.refreshSession(refreshToken, 'Chrome')); } catch (e) { expect(e.code).toBe('SESSION_REVOKED'); return; }
    }
    jest.advanceTimersByTime(20 * MIN);
    await expect(core.refreshSession(refreshToken, 'Chrome')).rejects.toMatchObject({ code: 'SESSION_REVOKED' });
  });
});

describe('idle timeout', () => {
  test('refresh after 15 minutes without activity is refused and the family is revoked', async () => {
    const { admin, core, repository } = setup();
    const { refreshToken } = await core.startSession(admin, 'Chrome');
    jest.advanceTimersByTime(16 * MIN);
    await expect(core.refreshSession(refreshToken, 'Chrome')).rejects.toMatchObject({ code: 'SESSION_REVOKED', reason: 'idle' });
    expect(repository.rows.every((r) => r.revokedAt)).toBe(true);
  });

  test('activity recorded by touchSession keeps the session alive', async () => {
    const { admin, core, repository } = setup();
    const { refreshToken } = await core.startSession(admin, 'Chrome');
    jest.advanceTimersByTime(14 * MIN);
    await core.touchSession(repository.rows[0].familyId);
    jest.advanceTimersByTime(14 * MIN);
    await expect(core.refreshSession(refreshToken, 'Chrome')).resolves.toHaveProperty('token');
  });
});

describe('reuse detection', () => {
  test('replaying a rotated refresh token revokes the whole family and raises a critical alert', async () => {
    const { admin, core, repository, notify } = setup();
    const { refreshToken } = await core.startSession(admin, 'Chrome');
    await core.refreshSession(refreshToken, 'Chrome');
    await expect(core.refreshSession(refreshToken, 'Chrome')).rejects.toMatchObject({ code: 'SESSION_REVOKED', reason: 'reused' });
    expect(repository.rows.every((r) => r.revokedAt)).toBe(true);
    expect(notify).toHaveBeenCalledWith(expect.objectContaining({ action: 'security.refresh_token.reused', severity: 'critical', entityId: 7 }));
  });

  test('an unknown refresh token is SESSION_REVOKED without an alert', async () => {
    const { core, notify } = setup();
    await expect(core.refreshSession('nope', 'Chrome')).rejects.toMatchObject({ code: 'SESSION_REVOKED', reason: 'invalid' });
    expect(notify).not.toHaveBeenCalled();
  });

  test('a failing notifier never changes the rejection', async () => {
    const { admin, repository } = setup();
    const core = createAdminSessionCore({ repository, getSecret: () => SECRET, notify: () => { throw new Error('sentry down'); } });
    const { refreshToken } = await core.startSession(admin, 'Chrome');
    await core.refreshSession(refreshToken, 'Chrome');
    await expect(core.refreshSession(refreshToken, 'Chrome')).rejects.toMatchObject({ code: 'SESSION_REVOKED' });
  });
});

describe('account state at refresh', () => {
  test('a disabled admin cannot refresh and the family is revoked', async () => {
    const { admin, core, repository } = setup();
    const { refreshToken } = await core.startSession(admin, 'Chrome');
    admin.disabledAt = new Date();
    await expect(core.refreshSession(refreshToken, 'Chrome')).rejects.toMatchObject({ code: 'ACCOUNT_SUSPENDED' });
    expect(repository.rows.every((r) => r.revokedAt)).toBe(true);
  });

  test('a locked admin cannot refresh', async () => {
    const { admin, core } = setup();
    const { refreshToken } = await core.startSession(admin, 'Chrome');
    admin.lockedUntil = new Date(Date.now() + 5 * MIN);
    await expect(core.refreshSession(refreshToken, 'Chrome')).rejects.toMatchObject({ code: 'ACCOUNT_LOCKED' });
  });

  test('bumpTokenVersionAndRevoke ends every session at once', async () => {
    const { admin, core, repository } = setup();
    const a = await core.startSession(admin, 'A');
    await core.startSession(admin, 'B');
    await core.bumpTokenVersionAndRevoke(admin.id);
    expect(admin.tokenVersion).toBe(1);
    expect(repository.rows.every((r) => r.revokedAt)).toBe(true);
    await expect(core.refreshSession(a.refreshToken, 'A')).rejects.toMatchObject({ code: 'SESSION_REVOKED' });
  });
});

describe('concurrent sessions and logout', () => {
  test('a fourth session revokes the oldest, keeping three', async () => {
    const { admin, core, repository } = setup();
    const sessions = [];
    for (let i = 0; i < 4; i++) {
      jest.advanceTimersByTime(1000);
      sessions.push(await core.startSession(admin, 'Device ' + i));
    }
    const live = repository.rows.filter((r) => !r.revokedAt);
    expect(live).toHaveLength(3);
    expect(live.map((r) => r.deviceInfo).sort()).toEqual(['Device 1', 'Device 2', 'Device 3']);
    await expect(core.refreshSession(sessions[0].refreshToken, 'Device 0')).rejects.toMatchObject({ code: 'SESSION_REVOKED' });
  });

  test('logout revokes the session family server-side', async () => {
    const { admin, core, repository } = setup();
    const { refreshToken } = await core.startSession(admin, 'Chrome');
    await core.logout(refreshToken);
    expect(repository.rows.every((r) => r.revokedAt)).toBe(true);
    await expect(core.refreshSession(refreshToken, 'Chrome')).rejects.toMatchObject({ code: 'SESSION_REVOKED' });
  });

  test('device id and ip reach the device list', async () => {
    const { admin, core } = setup();
    await core.startSession(admin, 'Chrome on Windows', { deviceId: 'dev-9', ip: '10.0.0.5' });
    const list = await core.listSessions(admin.id);
    expect(list[0]).toMatchObject({ deviceId: 'dev-9', lastIp: '10.0.0.5', deviceInfo: 'Chrome on Windows' });
  });
});