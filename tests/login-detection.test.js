'use strict';

jest.mock('expo-server-sdk', () => ({
  Expo: class {
    static isExpoPushToken() { return true; }
    chunkPushNotifications(m) { return [m]; }
    sendPushNotificationsAsync() { return Promise.resolve([]); }
  },
}));

jest.mock('../src/core/detection/evaluator', () => ({ evaluateInline: jest.fn(async () => []) }));
jest.mock('../src/domains/pharmacy/detection/alert.service', () => ({ deliver: jest.fn(async () => {}) }));
jest.mock('../src/core/audit/security-event', () => ({
  record: jest.fn(async () => ({})),
  notify: jest.fn(() => {}),
}));
jest.mock('../src/core/database/prisma', () => ({}));
jest.mock('../src/domains/auth/pharmacy/pharmacy-session.service', () => ({
  startSession: jest.fn(async () => ({ token: 't', refreshToken: 'r' })),
}));
jest.mock('../src/domains/auth/pharmacy/pharmacy-auth.repository', () => ({
  findPharmacyUserByEmail: jest.fn(),
  updatePharmacyUser: jest.fn(async () => ({})),
}));
jest.mock('../src/utils/pin-crypto', () => ({
  hashPin: jest.fn(async () => 'hash'),
  verifyPin: jest.fn(async () => false),
  needsUpgrade: jest.fn(() => false),
  DUMMY_HASH_V2: 'dummy',
}));
jest.mock('../src/utils/pin-blocklist', () => ({ isWeakPin: jest.fn(() => ({ blocked: false })) }));

const repo = require('../src/domains/auth/pharmacy/pharmacy-auth.repository');
const pinCrypto = require('../src/utils/pin-crypto');
const evaluatorMock = require('../src/core/detection/evaluator');
const alertMock = require('../src/domains/pharmacy/detection/alert.service');
const securityMock = require('../src/core/audit/security-event');

const service = require('../src/domains/auth/pharmacy/pharmacy-auth.service');
const { byId } = require('../src/core/detection/rules');
const { ACTIONS } = require('../src/core/audit/catalogue');

const flush = async () => {
  for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
};

const NOW = new Date('2026-12-04T12:00:00Z');

function ctx(over = {}) {
  return {
    now: NOW,
    pharmacyId: 1,
    actor: { id: 7, role: 'STAFF', label: 'user:7' },
    settings: null,
    event: null,
    throttle: null,
    recentEvents: [],
    recentSales: [],
    recentAdjustments: [],
    ...over,
  };
}

function userAt(failedAttempts, over = {}) {
  return {
    id: 7,
    email: 'a@b.co',
    role: 'STAFF',
    pharmacyId: 1,
    failedAttempts,
    lockedUntil: null,
    pinHashVersion: 2,
    password: 'hash',
    phone: '08030000000',
    lastLoginAt: null,
    Pharmacy: { id: 1 },
    ...over,
  };
}

beforeEach(() => {
  jest.clearAllMocks();
  evaluatorMock.evaluateInline.mockResolvedValue([]);
  pinCrypto.verifyPin.mockResolvedValue(false);
});

// ---------------------------------------------------------------------------
// brute_force — service-driven (8th failure delivers an alert)
// ---------------------------------------------------------------------------

test('8th failure delivers brute_force exactly once', async () => {
  repo.findPharmacyUserByEmail.mockResolvedValueOnce(userAt(7));
  repo.updatePharmacyUser.mockResolvedValueOnce({});
  evaluatorMock.evaluateInline.mockResolvedValueOnce([
    { ruleId: 'brute_force', action: ACTIONS.DETECTION_BRUTE_FORCE, severity: 'warning', summary: 'x', detail: {} },
  ]);

  await expect(
    service.loginUser({ email: 'a@b.co', pin: '111111', deviceInfo: {}, meta: { ip: '1.2.3.4' } }),
  ).rejects.toMatchObject({ code: 'INVALID_CREDENTIALS' });
  await flush();

  expect(evaluatorMock.evaluateInline).toHaveBeenCalledWith(
    ['brute_force', 'credential_stuffing'],
    expect.objectContaining({
      throttle: expect.objectContaining({ count: 8 }),
      pharmacyId: 1,
    }),
  );
  expect(alertMock.deliver).toHaveBeenCalledTimes(1);
});

test('7th failure does not deliver (rule returns null below 8)', async () => {
  repo.findPharmacyUserByEmail.mockResolvedValueOnce(userAt(6));
  repo.updatePharmacyUser.mockResolvedValueOnce({});
  // Real rule, not a mock finding.
  evaluatorMock.evaluateInline.mockImplementationOnce(async (ids, c) =>
    byId.brute_force.evaluate(c) ? [{ ruleId: 'brute_force' }] : []);

  await expect(
    service.loginUser({ email: 'a@b.co', pin: '111111', deviceInfo: {}, meta: { ip: '1.2.3.4' } }),
  ).rejects.toMatchObject({ code: 'INVALID_CREDENTIALS' });
  await flush();

  expect(alertMock.deliver).not.toHaveBeenCalled();
});

test('unknown email writes the event but never runs detection', async () => {
  repo.findPharmacyUserByEmail.mockResolvedValueOnce(null);

  await expect(
    service.loginUser({ email: 'nobody@x.co', pin: '111111', deviceInfo: {}, meta: { ip: '9.9.9.9' } }),
  ).rejects.toMatchObject({ code: 'INVALID_CREDENTIALS' });
  await flush();

  expect(evaluatorMock.evaluateInline).not.toHaveBeenCalled();
  expect(securityMock.record).toHaveBeenCalledWith(
    expect.anything(),
    expect.objectContaining({ action: ACTIONS.AUTH_LOGIN_FAILED }),
    { skipFlood: true },
  );
});

// ---------------------------------------------------------------------------
// credential_stuffing — rule directly (synthetic ctx; the service test can't
// seed AuditEvent rows)
// ---------------------------------------------------------------------------

test('10 distinct accounts from one ipHash fire credential_stuffing', () => {
  const rows = Array.from({ length: 10 }, (_, i) => ({
    action: ACTIONS.AUTH_LOGIN_FAILED,
    occurredAt: NOW,
    actorId: String(i + 1),
    payload: { accountKey: `acct-${i}`, ipHash: 'ip-hash-a' },
  }));
  const f = byId.credential_stuffing.evaluate(ctx({ recentEvents: rows }));
  expect(f).not.toBeNull();
  expect(f.action).toBe(ACTIONS.DETECTION_CREDENTIAL_STUFFING);
  expect(f.detail.accounts).toBe(10);
});

test('10 accounts across 10 different ipHashes do not fire', () => {
  const rows = Array.from({ length: 10 }, (_, i) => ({
    action: ACTIONS.AUTH_LOGIN_FAILED,
    occurredAt: NOW,
    actorId: String(i + 1),
    payload: { accountKey: `acct-${i}`, ipHash: `ip-${i}` },
  }));
  expect(byId.credential_stuffing.evaluate(ctx({ recentEvents: rows }))).toBeNull();
});

// ---------------------------------------------------------------------------
// dormant_wakeup — service-driven (success after a long gap)
// ---------------------------------------------------------------------------

test('successful login after 90 inactive days delivers dormant_wakeup', async () => {
  const ninetyDaysAgo = new Date(NOW.getTime() - 90 * 86400000);
  repo.findPharmacyUserByEmail.mockResolvedValueOnce(userAt(0, { lastLoginAt: ninetyDaysAgo }));
  repo.updatePharmacyUser.mockResolvedValueOnce({});
  pinCrypto.verifyPin.mockResolvedValueOnce(true);
  evaluatorMock.evaluateInline.mockResolvedValueOnce([
    { ruleId: 'dormant_wakeup', action: ACTIONS.DETECTION_DORMANT_WAKEUP, severity: 'info', summary: 'x', detail: { inactiveDays: 90 } },
  ]);

  await service.loginUser({ email: 'a@b.co', pin: '111111', deviceInfo: {}, meta: { ip: '1.2.3.4' } });

  expect(evaluatorMock.evaluateInline).toHaveBeenCalledWith(
    ['dormant_wakeup'],
    expect.objectContaining({
      event: expect.objectContaining({ payload: expect.objectContaining({ inactiveDays: expect.any(Number) }) }),
    }),
  );
  expect(alertMock.deliver).toHaveBeenCalledTimes(1);
});

test('successful login after 10 inactive days does not fire dormant_wakeup', async () => {
  const tenDaysAgo = new Date(NOW.getTime() - 10 * 86400000);
  repo.findPharmacyUserByEmail.mockResolvedValueOnce(userAt(0, { lastLoginAt: tenDaysAgo }));
  repo.updatePharmacyUser.mockResolvedValueOnce({});
  pinCrypto.verifyPin.mockResolvedValueOnce(true);

  await service.loginUser({ email: 'a@b.co', pin: '111111', deviceInfo: {}, meta: { ip: '1.2.3.4' } });

  expect(evaluatorMock.evaluateInline).not.toHaveBeenCalledWith(['dormant_wakeup'], expect.anything());
});