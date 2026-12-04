'use strict';

jest.mock('expo-server-sdk', () => ({
  Expo: class {
    static isExpoPushToken() { return true; }
    chunkPushNotifications(m) { return [m]; }
    sendPushNotificationsAsync() { return Promise.resolve([]); }
  },
}));

jest.mock('../src/core/database/prisma', () => ({
  pharmacy: { findMany: jest.fn(async () => []) },
  pharmacySetting: { findUnique: jest.fn(async () => null), upsert: jest.fn(async () => ({})) },
  auditEvent: { findMany: jest.fn(async () => []) },
  $queryRawUnsafe: jest.fn(async () => [{ locked: true }]),
}));

jest.mock('../src/domains/pharmacy/settings/settings.service', () => ({
  getSettings: jest.fn(async () => ({ dailyDigest: true })),
}));
jest.mock('../src/core/detection/evaluator', () => ({ managersOf: jest.fn(async () => [4, 9]) }));
jest.mock('../src/domains/pharmacy/push/push.service', () => ({
  sendToUsers: jest.fn(async () => ({ sent: 1, failed: 0, pruned: 0 })),
}));
jest.mock('../src/utils/audit-logger', () => ({ createAuditLog: jest.fn(async () => ({})) }));

const prismaMock = require('../src/core/database/prisma');
const settingsMock = require('../src/domains/pharmacy/settings/settings.service');
const pushMock = require('../src/domains/pharmacy/push/push.service');
const auditMock = require('../src/utils/audit-logger');
const job = require('../src/jobs/detection-digest');

beforeEach(() => {
  jest.clearAllMocks();
  settingsMock.getSettings.mockResolvedValue({ dailyDigest: true });
  pushMock.sendToUsers.mockResolvedValue({ sent: 1, failed: 0, pruned: 0 });
  prismaMock.pharmacySetting.findUnique.mockResolvedValue(null);
  prismaMock.auditEvent.findMany.mockResolvedValue([]);
});

// A fixed "now" inside a Lagos day: 2026-12-04 12:00 Lagos.
const NOW = new Date(Date.UTC(2026, 11, 4, 11, 0, 0));

test('formatDigest summarises counts by rule and severity', () => {
  const out = job.formatDigest([
    { action: 'security.detection.brute_force', severity: 'warning' },
    { action: 'security.detection.brute_force', severity: 'warning' },
    { action: 'security.detection.payout_risk', severity: 'critical' },
  ]);
  expect(out.total).toBe(3);
  expect(out.title).toMatch(/3 security findings/);
  expect(out.body).toMatch(/brute_force \(2\)/);
  expect(out.body).toMatch(/1 critical/);
});

test('formatDigest returns null on an empty day', () => {
  expect(job.formatDigest([])).toBeNull();
});

test('a quiet pharmacy sends nothing but still marks the day', async () => {
  prismaMock.pharmacy.findMany.mockResolvedValue([{ id: 1 }]);
  const res = await job.runOnce(NOW);
  expect(res.sent).toBe(0);
  expect(pushMock.sendToUsers).not.toHaveBeenCalled();
  expect(prismaMock.pharmacySetting.upsert).toHaveBeenCalledTimes(1);
});

test('a pharmacy with findings pushes to managers once', async () => {
  prismaMock.pharmacy.findMany.mockResolvedValue([{ id: 1 }]);
  prismaMock.auditEvent.findMany.mockResolvedValue([
    { action: 'security.detection.brute_force', severity: 'warning' },
  ]);
  const res = await job.runOnce(NOW);
  expect(res.sent).toBe(1);
  expect(pushMock.sendToUsers).toHaveBeenCalledWith([4, 9], expect.objectContaining({
    data: expect.objectContaining({ type: 'detection_digest' }),
  }));
});

test('already-sent today is skipped', async () => {
  prismaMock.pharmacy.findMany.mockResolvedValue([{ id: 1 }]);
  // lastDigestOn is "today" in Lagos.
  prismaMock.pharmacySetting.findUnique.mockResolvedValue({
    lastDigestOn: new Date('2026-12-04T00:00:00Z'),
  });
  const res = await job.runOnce(NOW);
  expect(res.sent).toBe(0);
  expect(prismaMock.auditEvent.findMany).not.toHaveBeenCalled();
});

test('dailyDigest disabled skips the pharmacy entirely', async () => {
  prismaMock.pharmacy.findMany.mockResolvedValue([{ id: 1 }]);
  settingsMock.getSettings.mockResolvedValue({ dailyDigest: false });
  const res = await job.runOnce(NOW);
  expect(res.sent).toBe(0);
  expect(pushMock.sendToUsers).not.toHaveBeenCalled();
});

test('a failed push writes ALERT_DELIVERY_FAILED and still marks the day', async () => {
  prismaMock.pharmacy.findMany.mockResolvedValue([{ id: 1 }]);
  prismaMock.auditEvent.findMany.mockResolvedValue([
    { action: 'security.detection.brute_force', severity: 'warning' },
  ]);
  pushMock.sendToUsers.mockResolvedValue({ sent: 0, failed: 1, pruned: 0 });
  await job.runOnce(NOW);
  expect(auditMock.createAuditLog).toHaveBeenCalledWith(expect.objectContaining({
    action: 'alert.delivery.failed',
    details: expect.objectContaining({ failedFor: 'detection_digest' }),
  }));
  expect(prismaMock.pharmacySetting.upsert).toHaveBeenCalled();
});