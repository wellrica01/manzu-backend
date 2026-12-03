// tests/pharmacy-sales-4b.test.js
// P-09 step 4b: refundSale, lookupSale, openShift, closeShift. Mocks Prisma
// and the repository; no DB.

process.env.JWT_SECRET = 'test-secret-0123456789abcdef0123456789abcdef-OK';

const mockTx = {
  sale: { update: jest.fn(), findFirst: jest.fn() },
  pharmacySetting: { findUnique: jest.fn() },
  posShift: { findFirst: jest.fn(), create: jest.fn(), update: jest.fn() },
  $executeRaw: jest.fn(),
  $queryRaw: jest.fn(),
};
const mockPrismaSaleFindFirst = jest.fn();
jest.mock('../src/core/database/prisma', () => ({
  $transaction: (fn) => fn(mockTx),
  sale: { findFirst: mockPrismaSaleFindFirst },
  posShift: { findFirst: jest.fn(), create: jest.fn() },
}));

jest.mock('../src/utils/audit-logger', () => ({ createAuditLog: jest.fn().mockResolvedValue(undefined) }));

const mockRepo = {
  findSaleById: jest.fn(),
  restockMedication: jest.fn(),
  markSaleRefunded: jest.fn(),
  getRefundSettings: jest.fn(),
  findOpenShiftForUser: jest.fn(),
  createShift: jest.fn(),
  closeShift: jest.fn(),
  computeExpectedCashForShift: jest.fn(),
};
jest.mock('../src/domains/pharmacy/sales/pharmacy-sales.repository', () => mockRepo);

const { createAuditLog } = require('../src/utils/audit-logger');
const service = require('../src/domains/pharmacy/sales/pharmacy-sales.service');

const PHARMACIST = { id: 50, pharmacyId: 7, role: 'PHARMACIST', capabilities: ['pos.refund', 'pos.void', 'sales.view.all', 'pos.shift'] };
const STAFF = { id: 42, pharmacyId: 7, role: 'STAFF', capabilities: ['pos.shift'] };

function makeSale(overrides = {}) {
  return {
    id: 999, pharmacyId: 7, cashierId: 42, receiptNo: 123, status: 'COMPLETED',
    totalKobo: 50000, paymentMethod: 'CASH', createdAt: new Date(),
    saleItems: [
      { medicationId: 100, quantity: 2, unitPriceKobo: 25000, nameSnapshot: 'Paracetamol' },
    ],
    ...overrides,
  };
}

beforeEach(() => {
  jest.clearAllMocks();
  mockRepo.getRefundSettings.mockResolvedValue({ refundLimitKobo: 5000000 });
  mockRepo.markSaleRefunded.mockImplementation((_tx, id) => Promise.resolve({ id, status: 'REFUNDED', receiptNo: 123 }));
});

describe('refundSale (4b)', () => {
  test('full refund flips status and writes audit', async () => {
    mockRepo.findSaleById.mockResolvedValue(makeSale());
    const { isFull, refundTotalKobo } = await service.refundSale({
      actor: PHARMACIST, pharmacyId: 7, saleId: 999,
      lines: [{ medicationId: 100, quantity: 2 }], reasonCode: 'MISTAKE',
    });
    expect(isFull).toBe(true);
    expect(refundTotalKobo).toBe(50000);
    expect(mockRepo.restockMedication).toHaveBeenCalledWith(mockTx, 7, 100, 2);
    expect(mockRepo.markSaleRefunded).toHaveBeenCalled();
    expect(createAuditLog.mock.calls.find((c) => c[0].action === 'pos.sale.refunded')).toBeDefined();
  });

  test('partial refund leaves original status COMPLETED', async () => {
    mockRepo.findSaleById.mockResolvedValue(makeSale());
    const { isFull } = await service.refundSale({
      actor: PHARMACIST, pharmacyId: 7, saleId: 999,
      lines: [{ medicationId: 100, quantity: 1 }], reasonCode: 'MISTAKE',
    });
    expect(isFull).toBe(false);
    expect(mockRepo.markSaleRefunded).not.toHaveBeenCalled();
  });

  test('over the refund limit throws APPROVAL_REQUIRED', async () => {
    mockRepo.findSaleById.mockResolvedValue(makeSale());
    mockRepo.getRefundSettings.mockResolvedValue({ refundLimitKobo: 1000 });
    await expect(service.refundSale({
      actor: PHARMACIST, pharmacyId: 7, saleId: 999,
      lines: [{ medicationId: 100, quantity: 2 }], reasonCode: 'MISTAKE',
    })).rejects.toMatchObject({ code: 'APPROVAL_REQUIRED' });
  });

  test('refund of a VOIDED sale throws CONFLICT', async () => {
    mockRepo.findSaleById.mockResolvedValue(makeSale({ status: 'VOIDED' }));
    await expect(service.refundSale({
      actor: PHARMACIST, pharmacyId: 7, saleId: 999,
      lines: [{ medicationId: 100, quantity: 1 }], reasonCode: 'MISTAKE',
    })).rejects.toMatchObject({ code: 'CONFLICT' });
  });
});

describe('lookupSale (4b)', () => {
  test('hides totals from staff without sales.view.all', async () => {
    mockPrismaSaleFindFirst.mockResolvedValue(makeSale());
    const s = await service.lookupSale({ actor: STAFF, pharmacyId: 7, receiptNo: 123 });
    expect(s.totalKobo).toBeUndefined();
    expect(s.items[0].price).toBeUndefined();
    expect(s.items[0].name).toBe('Paracetamol');
  });

  test('manager with sales.view.all sees totals', async () => {
    mockPrismaSaleFindFirst.mockResolvedValue(makeSale());
    const s = await service.lookupSale({ actor: PHARMACIST, pharmacyId: 7, receiptNo: 123 });
    expect(s.totalKobo).toBe(50000);
    expect(s.items[0].price).toBe(250);
  });
});

describe('shifts (4b)', () => {
  test('openShift refuses when one is already open', async () => {
    mockRepo.findOpenShiftForUser.mockResolvedValue({ id: 1 });
    await expect(service.openShift({ actor: STAFF, pharmacyId: 7, openingCashKobo: 1000 }))
      .rejects.toMatchObject({ code: 'CONFLICT' });
  });

  test('openShift creates when none open', async () => {
    mockRepo.findOpenShiftForUser.mockResolvedValue(null);
    mockRepo.createShift.mockResolvedValue({ id: 5, openedAt: new Date() });
    const r = await service.openShift({ actor: STAFF, pharmacyId: 7, openingCashKobo: 1000 });
    expect(r.id).toBe(5);
  });

  test('closeShift computes expected cash', async () => {
    mockRepo.findOpenShiftForUser.mockResolvedValue({ id: 5, pharmacyId: 7, userId: 42, openedAt: new Date() });
    mockRepo.computeExpectedCashForShift.mockResolvedValue(BigInt(100000));
    mockRepo.closeShift.mockResolvedValue({ id: 5, closedAt: new Date(), expectedCashKobo: BigInt(100000), countedCashKobo: BigInt(100000), differenceKobo: BigInt(0) });
    const r = await service.closeShift({ actor: STAFF, pharmacyId: 7, countedCashKobo: 100000 });
    expect(r.differenceKobo).toBe(BigInt(0));
  });
});