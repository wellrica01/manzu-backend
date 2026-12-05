'use strict';
process.env.NODE_ENV = 'test';

const A = 100;
const B_DEVICE = 999;

const mockTx = { $queryRaw: jest.fn(), pharmacyUser: { findMany: jest.fn() } };
const mockPrisma = { $queryRaw: jest.fn(), $transaction: (fn) => fn(mockTx) };
const mockRepo = {
  listDevicesForUser: jest.fn(), findDeviceById: jest.fn(),
  revokeDevice: jest.fn(), approveDevice: jest.fn(), denyDevice: jest.fn(),
};
const mockSession = { revokeAllForUser: jest.fn() };
const mockPush = { sendToUsers: jest.fn() };
const mockAudit = jest.fn();

jest.mock('../src/core/database/prisma', () => mockPrisma);
jest.mock('../src/domains/auth/pharmacy/pharmacy-session.repository', () => mockRepo);
jest.mock('../src/domains/auth/pharmacy/pharmacy-session.service', () => mockSession);
jest.mock('../src/domains/pharmacy/push/push.service', () => mockPush);
jest.mock('../src/utils/audit-logger', () => ({ createAuditLog: (...a) => mockAudit(...a) }));
jest.mock('../src/core/audit/catalogue', () => ({
  ACTIONS: {
    DEVICE_REVOKED: 'device.revoked', DEVICE_APPROVED: 'device.approved',
    DEVICE_DENIED: 'device.denied', ALERT_DELIVERY_FAILED: 'alert.delivery.failed',
  },
}));
jest.mock('../src/config/constants', () => ({ HTTP_STATUS: { NOT_FOUND: 404, FORBIDDEN: 403 } }));

const service = require('../src/domains/pharmacy/devices/devices.service');

// $queryRaw is called as a tagged template: (strings, ...values)
const sqlOf = (call) => call[0].join('?');
const valuesOf = (call) => call.slice(1);
const OWN_ROW = { id: B_DEVICE, deviceId: 'dev-x', actorId: 7, actorType: 'pharmacy_user' };

beforeEach(() => {
  Object.values(mockRepo).forEach((f) => f.mockReset());
  mockTx.$queryRaw.mockReset().mockResolvedValue([]);
  mockTx.pharmacyUser.findMany.mockReset().mockResolvedValue([{ id: 5 }]);
  mockPrisma.$queryRaw.mockReset().mockResolvedValue([]);
  mockSession.revokeAllForUser.mockReset().mockResolvedValue(undefined);
  mockPush.sendToUsers.mockReset().mockResolvedValue({ sent: 1 });
  mockAudit.mockReset().mockResolvedValue(undefined);
});

describe('V13 devices.service: tenancy is enforced in the service, not just the route', () => {
  test('approveDevice: a device owned by another pharmacy is 404 and nothing is written', async () => {
    await expect(service.approveDevice({ pharmacyId: A, approverUserId: 1, deviceRowId: B_DEVICE }))
      .rejects.toMatchObject({ status: 404, code: 'NOT_FOUND' });
    expect(mockRepo.approveDevice).not.toHaveBeenCalled();
    expect(mockAudit).not.toHaveBeenCalled();
    expect(mockPush.sendToUsers).not.toHaveBeenCalled();
  });

  test('approveDevice: the lookup is bound to the caller pharmacy', async () => {
    mockTx.$queryRaw.mockResolvedValue([OWN_ROW]);
    await service.approveDevice({ pharmacyId: A, approverUserId: 1, deviceRowId: B_DEVICE });
    const call = mockTx.$queryRaw.mock.calls[0];
    expect(valuesOf(call)).toEqual([B_DEVICE, A]);
    expect(sqlOf(call)).toMatch(/u\."pharmacyId"\s*=\s*\?/);
    expect(mockRepo.approveDevice).toHaveBeenCalledTimes(1);
  });

  test('denyDevice: a foreign device is 404, nothing denied, no sessions revoked', async () => {
    await expect(service.denyDevice({ pharmacyId: A, denierUserId: 1, deviceRowId: B_DEVICE }))
      .rejects.toMatchObject({ status: 404, code: 'NOT_FOUND' });
    expect(mockRepo.denyDevice).not.toHaveBeenCalled();
    expect(mockSession.revokeAllForUser).not.toHaveBeenCalled();
    expect(mockAudit).not.toHaveBeenCalled();
  });

  test('denyDevice: an own-pharmacy device revokes only that owner sessions', async () => {
    mockTx.$queryRaw.mockResolvedValue([OWN_ROW]);
    await service.denyDevice({ pharmacyId: A, denierUserId: 1, deviceRowId: B_DEVICE });
    expect(mockSession.revokeAllForUser).toHaveBeenCalledWith(7);
  });

  test('revokeOwnDevice: another user device is 404 and not revoked', async () => {
    mockRepo.findDeviceById.mockResolvedValue({ id: B_DEVICE, actorType: 'pharmacy_user', actorId: 2, deviceId: 'x' });
    await expect(service.revokeOwnDevice({ userId: 1, deviceRowId: B_DEVICE }))
      .rejects.toMatchObject({ status: 404, code: 'NOT_FOUND' });
    expect(mockRepo.revokeDevice).not.toHaveBeenCalled();
    expect(mockAudit).not.toHaveBeenCalled();
  });

  test('revokeOwnDevice: same actorId but a different actorType is 404', async () => {
    mockRepo.findDeviceById.mockResolvedValue({ id: B_DEVICE, actorType: 'admin', actorId: 1, deviceId: 'x' });
    await expect(service.revokeOwnDevice({ userId: 1, deviceRowId: B_DEVICE }))
      .rejects.toMatchObject({ status: 404 });
    expect(mockRepo.revokeDevice).not.toHaveBeenCalled();
  });

  test('revokeOwnDevice: a missing device is 404', async () => {
    mockRepo.findDeviceById.mockResolvedValue(null);
    await expect(service.revokeOwnDevice({ userId: 1, deviceRowId: B_DEVICE }))
      .rejects.toMatchObject({ status: 404 });
    expect(mockRepo.revokeDevice).not.toHaveBeenCalled();
  });

  test('listTeamDevices: the join is bound to the caller pharmacy', async () => {
    await service.listTeamDevices(A);
    const call = mockPrisma.$queryRaw.mock.calls[0];
    expect(valuesOf(call)).toEqual([A]);
    expect(sqlOf(call)).toMatch(/u\."pharmacyId"\s*=\s*\?/);
  });

  test('listOwnDevices: only the caller own actor is queried', async () => {
    await service.listOwnDevices(1);
    expect(mockRepo.listDevicesForUser).toHaveBeenCalledWith({ actorType: 'pharmacy_user', actorId: 1 });
  });
});