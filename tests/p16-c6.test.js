// tests/p16-c6.test.js
// P-16 C6: GET /api/auth/devices marks the current device, exposes hasKey, and never lists
// the raw deviceId or public key. Unit level: no database, no network.

jest.mock('../src/core/database/prisma', () => ({}));
jest.mock('../src/domains/auth/pharmacy/pharmacy-session.repository', () => ({ listDevicesForUser: jest.fn() }));
jest.mock('../src/domains/auth/pharmacy/pharmacy-session.service', () => ({ revokeAllForUser: jest.fn() }));
jest.mock('../src/domains/pharmacy/push/push.service', () => ({ sendToUsers: jest.fn() }));
jest.mock('../src/utils/audit-logger', () => ({ createAuditLog: jest.fn() }));
jest.mock('../src/core/audit/catalogue', () => ({ ACTIONS: {} }));
jest.mock('../src/config/constants', () => ({ HTTP_STATUS: { NOT_FOUND: 404, FORBIDDEN: 403 } }));

jest.mock('../src/middleware/auth', () => ({
  authenticatePharmacy: (req, _res, next) => {
    req.user = { userId: 6, pharmacyId: 1 };
    next();
  },
}));
jest.mock('../src/core/authz/require-capability', () => ({ requireCapability: () => (_req, _res, next) => next() }));
jest.mock('../src/core/errors/send-error', () => ({
  sendError: (res, status, code, message) => res.status(status).json({ error: code, message }),
}));
jest.mock('../src/domains/pharmacy/devices/devices.service', () => ({
  listOwnDevices: jest.fn(async () => []),
  revokeOwnDevice: jest.fn(),
  listTeamDevices: jest.fn(),
  approveDevice: jest.fn(),
  denyDevice: jest.fn(),
}));

const express = require('express');
const request = require('supertest');

const repo = require('../src/domains/auth/pharmacy/pharmacy-session.repository');
const mockedService = require('../src/domains/pharmacy/devices/devices.service');
// The route tests use the mocked service; the service tests need the real one.
const realService = jest.requireActual('../src/domains/pharmacy/devices/devices.service');

// A full UserDevice row as Prisma would return it, secrets included.
const row = (over = {}) => ({
  id: BigInt(12),
  actorType: 'pharmacy_user',
  actorId: 6,
  deviceId: 'secret-device-id-aaa',
  label: 'Samsung A54',
  platform: 'android',
  trusted: true,
  approvedAt: new Date('2026-12-01T10:00:00Z'),
  approvedById: 3,
  revokedAt: null,
  firstSeenAt: new Date('2026-11-01T10:00:00Z'),
  lastSeenAt: new Date('2026-12-07T10:00:00Z'),
  publicKey: '-----BEGIN PUBLIC KEY-----\nPEM-SECRET\n-----END PUBLIC KEY-----\n',
  ...over,
});

describe('listOwnDevices (service)', () => {
  beforeEach(() => jest.clearAllMocks());

  test('returns a fixed whitelist: no deviceId, publicKey, actorId or approvedById', async () => {
    repo.listDevicesForUser.mockResolvedValue([row()]);
    const out = await realService.listOwnDevices(6, 'secret-device-id-aaa');
    expect(Object.keys(out[0]).sort()).toEqual(
      ['approvedAt', 'current', 'firstSeenAt', 'hasKey', 'id', 'label', 'lastSeenAt', 'platform', 'revokedAt', 'trusted'].sort()
    );
    const json = JSON.stringify(out); // also proves the BigInt id serialises
    expect(json).not.toContain('secret-device-id-aaa');
    expect(json).not.toContain('PEM-SECRET');
  });

  test('id is a string (BigInt cannot be serialised)', async () => {
    repo.listDevicesForUser.mockResolvedValue([row({ id: BigInt(12) })]);
    const out = await realService.listOwnDevices(6, null);
    expect(out[0].id).toBe('12');
  });

  test('current is true only for the row matching the caller device id', async () => {
    repo.listDevicesForUser.mockResolvedValue([
      row({ id: BigInt(1), deviceId: 'dev-a' }),
      row({ id: BigInt(2), deviceId: 'dev-b' }),
    ]);
    const out = await realService.listOwnDevices(6, 'dev-b');
    expect(out.map((d) => d.current)).toEqual([false, true]);
  });

  test.each([[undefined], [null], ['']])('no caller device id (%p): nothing is current', async (id) => {
    repo.listDevicesForUser.mockResolvedValue([row({ deviceId: 'dev-a' })]);
    const out = await realService.listOwnDevices(6, id);
    expect(out[0].current).toBe(false);
  });

  test('hasKey reflects whether a public key is stored, as a boolean only', async () => {
    repo.listDevicesForUser.mockResolvedValue([
      row({ id: BigInt(1), publicKey: 'pem' }),
      row({ id: BigInt(2), publicKey: null }),
      row({ id: BigInt(3), publicKey: undefined }),
    ]);
    const out = await realService.listOwnDevices(6, null);
    expect(out.map((d) => d.hasKey)).toEqual([true, false, false]);
  });

  test('a revoked device is still listed with its revokedAt (the app filters it)', async () => {
    const when = new Date('2026-12-05T00:00:00Z');
    repo.listDevicesForUser.mockResolvedValue([row({ revokedAt: when })]);
    const out = await realService.listOwnDevices(6, 'secret-device-id-aaa');
    expect(out[0].revokedAt).toBe(when);
  });

  test('still works with one argument and an empty or missing repo result', async () => {
    repo.listDevicesForUser.mockResolvedValue(undefined);
    await expect(realService.listOwnDevices(6)).resolves.toEqual([]);
    expect(repo.listDevicesForUser).toHaveBeenCalledWith({ actorType: 'pharmacy_user', actorId: 6 });
  });
});

describe('GET /auth/devices (route)', () => {
  const app = () => {
    const a = express();
    a.use(require('../src/routes/devices'));
    return a;
  };

  beforeEach(() => {
    jest.clearAllMocks();
    mockedService.listOwnDevices.mockResolvedValue([]);
  });

  test('passes the caller user id and the trimmed X-Device-Id to the service', async () => {
    const r = await request(app()).get('/auth/devices').set('X-Device-Id', '  dev-123  ');
    expect(r.status).toBe(200);
    expect(mockedService.listOwnDevices).toHaveBeenCalledWith(6, 'dev-123');
  });

  test('no header: null device id, request still succeeds', async () => {
    const r = await request(app()).get('/auth/devices');
    expect(r.status).toBe(200);
    expect(mockedService.listOwnDevices).toHaveBeenCalledWith(6, null);
  });

  test('an oversized header is cut to 64 characters', async () => {
    await request(app()).get('/auth/devices').set('X-Device-Id', 'x'.repeat(200));
    expect(mockedService.listOwnDevices).toHaveBeenCalledWith(6, 'x'.repeat(64));
  });
});
