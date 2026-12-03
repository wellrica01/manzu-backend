// tests/pharmacy-activity-summary.test.js
// P-11 step 4: drill-down and overview service functions, full Prisma mocks.

const mockSaleAggregate = jest.fn();
const mockAuditCount = jest.fn();
const mockAuditFindFirst = jest.fn();
const mockStockAdjustmentCount = jest.fn();
const mockPharmacyUserFindMany = jest.fn();
const mockPharmacyUserCount = jest.fn();
const mockUserDeviceCount = jest.fn();
const mockBankChangeFindMany = jest.fn();

jest.mock('../src/core/database/prisma', () => ({
  sale: { aggregate: mockSaleAggregate },
  auditEvent: { count: mockAuditCount, findFirst: mockAuditFindFirst },
  stockAdjustment: { count: mockStockAdjustmentCount },
  pharmacyUser: { findMany: mockPharmacyUserFindMany, count: mockPharmacyUserCount },
  userDevice: { count: mockUserDeviceCount },
  bankChange: { findMany: mockBankChangeFindMany },
}));

const { summariseActivity, securityOverview } = require('../src/domains/pharmacy/activity/pharmacy-activity.service');

const MANAGER = { id: 1, role: 'MANAGER' };
const STAFF = { id: 42, role: 'STAFF' };

beforeEach(() => {
  jest.clearAllMocks();
  mockSaleAggregate.mockResolvedValue({ _count: { _all: 0 }, _sum: { totalKobo: 0, discountKobo: 0 } });
  mockAuditCount.mockResolvedValue(0);
  mockStockAdjustmentCount.mockResolvedValue(0);
  mockAuditFindFirst.mockResolvedValue(null);
  mockPharmacyUserFindMany.mockResolvedValue([]);
  mockPharmacyUserCount.mockResolvedValue(0);
  mockUserDeviceCount.mockResolvedValue(0);
  mockBankChangeFindMany.mockResolvedValue([]);
});

test('summariseActivity: manager sees aggregates for the target actor', async () => {
  mockSaleAggregate.mockResolvedValue({
    _count: { _all: 3 },
    _sum: { totalKobo: 15000, discountKobo: 500 },
  });
  mockAuditCount.mockResolvedValue(1);
  mockStockAdjustmentCount.mockResolvedValue(2);
  mockAuditFindFirst.mockResolvedValue({ occurredAt: new Date('2026-12-03T14:00:00Z') });

  const r = await summariseActivity({ actor: MANAGER, pharmacyId: 7, targetActorId: '42', date: '2026-12-03' });

  expect(r.actorId).toBe('42');
  expect(r.date).toBe('2026-12-03');
  expect(r.sales).toEqual({ count: 3, totalKobo: 15000 });
  expect(r.voids).toBe(1);
  expect(r.discountKobo).toBe(500);
  expect(r.adjustments).toBe(2);
});

test('summariseActivity: STAFF cannot read another user (FORBIDDEN_CAPABILITY)', async () => {
  await expect(
    summariseActivity({ actor: STAFF, pharmacyId: 7, targetActorId: '99' })
  ).rejects.toMatchObject({ code: 'FORBIDDEN_CAPABILITY' });
});

test('securityOverview: returns the five counters', async () => {
  mockPharmacyUserFindMany.mockResolvedValue([{ id: 1 }, { id: 2 }]);
  mockPharmacyUserCount.mockResolvedValueOnce(1).mockResolvedValueOnce(0); // oldPinHash, dormant
  mockUserDeviceCount.mockResolvedValue(2);
  mockBankChangeFindMany.mockResolvedValue([
    { id: 5, status: 'PENDING', newAccountLast4: '1234', nameMatch: 'MATCH', holdUntil: new Date(), createdAt: new Date() },
  ]);
  mockAuditCount.mockResolvedValue(3);

  const r = await securityOverview({ actor: MANAGER, pharmacyId: 7 });

  expect(r.oldPinHash).toBe(1);
  expect(r.dormantUsers).toBe(0);
  expect(r.staleDevices).toBe(2);
  expect(r.pendingBankChanges).toHaveLength(1);
  expect(r.openCriticalAlerts).toBe(3);
});

test('securityOverview: STAFF is refused', async () => {
  await expect(securityOverview({ actor: STAFF, pharmacyId: 7 }))
    .rejects.toMatchObject({ code: 'FORBIDDEN_CAPABILITY' });
});