'use strict';
process.env.NODE_ENV = 'test';

const A = 100;
const B_PHARMACY = 999;
const TARGET_OWN = 12345;
const TARGET_FOREIGN = 98765;

const mockAuditCreate = jest.fn();
const mockAuditFindFirst = jest.fn();
const mockPrisma = {
  auditEvent: { create: mockAuditCreate, findFirst: mockAuditFindFirst },
};

jest.mock('../src/core/database/prisma', () => mockPrisma);
jest.mock('../src/core/audit/catalogue', () => ({
  ACTIONS: { SECURITY_REPORTED: 'security.reported' },
}));
jest.mock('../src/core/authz/capabilities', () => ({
  roleHasCapability: () => true,
}));

const service = require('../src/domains/pharmacy/activity/pharmacy-activity.service');

const actor = { id: 7, role: 'MANAGER', name: 'Mgr' };
const notFound = (e) => e && e.status === 404 && e.code === 'NOT_FOUND';

beforeEach(() => {
  mockAuditCreate.mockReset().mockResolvedValue({});
  mockAuditFindFirst.mockReset().mockResolvedValue(null);
});

describe('V13k reportEvent: targetEventId must belong to the caller pharmacy', () => {
  test('foreign target event is 404 and nothing is written', async () => {
    mockAuditFindFirst.mockResolvedValue(null);
    let caught;
    try {
      await service.reportEvent({ actor, pharmacyId: A, targetEventId: TARGET_FOREIGN, note: 'x' });
    } catch (e) { caught = e; }
    expect(notFound(caught)).toBe(true);
    expect(mockAuditCreate).not.toHaveBeenCalled();
    // lookup itself must include pharmacyId (not just the id)
    const q = mockAuditFindFirst.mock.calls[0][0];
    expect(q.where.pharmacyId).toBe(A);
    expect(q.where.id.toString()).toBe(String(TARGET_FOREIGN));
  });

  test('own-pharmacy target event writes exactly one security.reported row', async () => {
    mockAuditFindFirst.mockResolvedValue({ id: BigInt(TARGET_OWN) });
    const out = await service.reportEvent({ actor, pharmacyId: A, targetEventId: TARGET_OWN, note: 'odd login' });
    expect(out).toEqual({ ok: true });
    expect(mockAuditCreate).toHaveBeenCalledTimes(1);
    const data = mockAuditCreate.mock.calls[0][0].data;
    expect(data.action).toBe('security.reported');
    expect(data.pharmacyId).toBe(A);
    expect(data.entityId).toBe(String(TARGET_OWN));
    expect(data.after.targetEventId).toBe(String(TARGET_OWN));
    expect(data.after.note).toBe('odd login');
  });

  test('non-numeric targetEventId is 404, not a 500 from BigInt()', async () => {
    let caught;
    try {
      await service.reportEvent({ actor, pharmacyId: A, targetEventId: 'not-a-number', note: null });
    } catch (e) { caught = e; }
    expect(notFound(caught)).toBe(true);
    expect(mockAuditCreate).not.toHaveBeenCalled();
    expect(mockAuditFindFirst).not.toHaveBeenCalled();
  });
});