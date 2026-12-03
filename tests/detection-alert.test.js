'use strict';

jest.mock('expo-server-sdk', () => ({
  Expo: class {
    static isExpoPushToken() { return true; }
    chunkPushNotifications(m) { return [m]; }
    sendPushNotificationsAsync() { return Promise.resolve([]); }
  },
}));

jest.mock('../src/utils/audit-logger', () => ({
  createAuditLog: jest.fn(async () => ({})),
}));

jest.mock('../src/domains/pharmacy/push/push.service', () => ({
  sendToUsers: jest.fn(async () => ({ sent: 1, failed: 0, pruned: 0 })),
  sendToPharmacy: jest.fn(async () => ({ sent: 1, failed: 0, pruned: 0 })),
}));

jest.mock('../src/core/detection/evaluator', () => ({
  managersOf: jest.fn(async () => [4, 9]),
}));

const auditMock = require('../src/utils/audit-logger');
const pushMock = require('../src/domains/pharmacy/push/push.service');

const { ACTIONS } = require('../src/core/audit/catalogue');
const alert = require('../src/domains/pharmacy/detection/alert.service');

beforeEach(() => {
  jest.clearAllMocks();
  pushMock.sendToUsers.mockResolvedValue({ sent: 1, failed: 0, pruned: 0 });
  auditMock.createAuditLog.mockResolvedValue({});
});

test('writes the audit event before pushing', async () => {
  await alert.deliver(
    [{ ruleId: 'brute_force', action: ACTIONS.DETECTION_BRUTE_FORCE, severity: 'warning', summary: 'x', detail: {} }],
    { pharmacyId: 1, actor: { id: 7, label: 'Manager A' } },
  );
  expect(auditMock.createAuditLog).toHaveBeenCalledWith(expect.objectContaining({
    action: ACTIONS.DETECTION_BRUTE_FORCE,
    actorType: 'user',
    actorId: '7',
  }));
  expect(pushMock.sendToUsers).toHaveBeenCalledWith([4, 9], expect.objectContaining({
    title: 'Security alert',
    data: expect.objectContaining({ ruleId: 'brute_force' }),
  }));
  expect(pushMock.sendToPharmacy).not.toHaveBeenCalled();
  const detCall = auditMock.createAuditLog.mock.calls[0][0];
  expect(detCall.details).toBeDefined();
  expect(detCall.after).toBeUndefined();
});

test('does not push for info findings', async () => {
  await alert.deliver(
    [{ ruleId: 'new_device', action: ACTIONS.DETECTION_NEW_DEVICE, severity: 'info', summary: 'x', detail: {} }],
    { pharmacyId: 1, actor: null },
  );
  expect(auditMock.createAuditLog).toHaveBeenCalled();
  expect(pushMock.sendToUsers).not.toHaveBeenCalled();
});

test('writes ALERT_DELIVERY_FAILED when no tickets are accepted', async () => {
  pushMock.sendToUsers.mockResolvedValueOnce({ sent: 0, failed: 1, pruned: 0 });
  await alert.deliver(
    [{ ruleId: 'brute_force', action: ACTIONS.DETECTION_BRUTE_FORCE, severity: 'critical', summary: 'x', detail: {} }],
    { pharmacyId: 1, actor: null },
  );
  expect(auditMock.createAuditLog).toHaveBeenCalledWith(expect.objectContaining({
    action: ACTIONS.ALERT_DELIVERY_FAILED,
    details: expect.objectContaining({ channel: 'push', failedFor: 'brute_force' }),
  }));
  const failCall = auditMock.createAuditLog.mock.calls.find(
    ([e]) => e.action === ACTIONS.ALERT_DELIVERY_FAILED,
  );
  expect(failCall[0].after).toBeUndefined();
});

test('never throws when the audit write fails', async () => {
  auditMock.createAuditLog.mockRejectedValueOnce(new Error('db down'));
  await expect(
    alert.deliver(
      [{ ruleId: 'brute_force', action: ACTIONS.DETECTION_BRUTE_FORCE, severity: 'warning', summary: 'x', detail: {} }],
      { pharmacyId: 1, actor: null },
    ),
  ).resolves.toBeUndefined();
});

test('never throws when push throws', async () => {
  pushMock.sendToUsers.mockRejectedValueOnce(new Error('expo down'));
  await expect(
    alert.deliver(
      [{ ruleId: 'brute_force', action: ACTIONS.DETECTION_BRUTE_FORCE, severity: 'critical', summary: 'x', detail: {} }],
      { pharmacyId: 1, actor: null },
    ),
  ).resolves.toBeUndefined();
});