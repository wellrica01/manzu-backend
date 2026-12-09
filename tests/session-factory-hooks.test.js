const { createSessionService } = require('../src/domains/auth/session/session-service.factory');

function repoStub() {
  const calls = { create: [], rotate: [] };
  return {
    calls,
    createRefreshToken: async (a) => { calls.create.push(a); },
    findRefreshTokenByHash: async () => ({ id: 1, familyId: 'fam', rotatedAt: null, revokedAt: null, expiresAt: new Date(Date.now() + 1e6), PharmacyUser: { id: 5 } }),
    rotateRefreshToken: async (row, a) => { calls.rotate.push(a); return true; },
    revokeFamily: async () => {},
    revokeAllForUser: async () => {},
  };
}

describe('session factory: pharmacy behaviour is unchanged without hooks', () => {
  test('expiry is the flat ttl and signAccess still receives the caller opts', async () => {
    const repository = repoStub();
    const signAccess = jest.fn(() => 'tok');
    const svc = createSessionService({ repository, signAccess, refreshTtlDays: 30 });
    await svc.startSession({ id: 5 }, 'phone', { client: 'mobile' });
    const days = (repository.calls.create[0].expiresAt.getTime() - Date.now()) / 86400000;
    expect(days).toBeGreaterThan(29.9);
    expect(days).toBeLessThan(30.1);
    expect(signAccess.mock.calls[0][2]).toMatchObject({ client: 'mobile' });
  });
});

describe('session factory hooks (A-02)', () => {
  test('nextRefreshExpiry is used on start (null) and rotate (previous row)', async () => {
    const repository = repoStub();
    const fixed = new Date('2030-01-01T00:00:00Z');
    const nextRefreshExpiry = jest.fn(() => fixed);
    const signAccess = jest.fn(() => 'tok');
    const svc = createSessionService({ repository, signAccess, nextRefreshExpiry });

    await svc.startSession({ id: 5 }, 'x');
    expect(nextRefreshExpiry).toHaveBeenLastCalledWith(null);
    expect(repository.calls.create[0].expiresAt).toBe(fixed);
    expect(signAccess.mock.calls[0][2].sessionEndsAt).toBe(fixed);

    await svc.refreshSession('raw', 'x');
    expect(nextRefreshExpiry.mock.calls[1][0]).toMatchObject({ familyId: 'fam' });
    expect(repository.calls.rotate[0].expiresAt).toBe(fixed);
  });

  test('assertRefreshAllowed can refuse a refresh before anything rotates', async () => {
    const repository = repoStub();
    const assertRefreshAllowed = jest.fn(async () => { const e = new Error('no'); e.code = 'SESSION_REVOKED'; throw e; });
    const svc = createSessionService({ repository, signAccess: () => 'tok', assertRefreshAllowed });
    await expect(svc.refreshSession('raw', 'x')).rejects.toMatchObject({ code: 'SESSION_REVOKED' });
    expect(repository.calls.rotate).toHaveLength(0);
  });

  test('device id and ip are passed to the repository on start and rotate', async () => {
    const repository = repoStub();
    const svc = createSessionService({ repository, signAccess: () => 'tok' });
    await svc.startSession({ id: 5 }, 'x', {}, { deviceId: 'd1', ip: '9.9.9.9' });
    await svc.refreshSession('raw', 'x', {}, { deviceId: 'd1', ip: '9.9.9.9' });
    expect(repository.calls.create[0]).toMatchObject({ deviceId: 'd1', ip: '9.9.9.9' });
    expect(repository.calls.rotate[0]).toMatchObject({ deviceId: 'd1', ip: '9.9.9.9' });
  });
});