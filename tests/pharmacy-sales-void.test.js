// tests/pharmacy-sales-void.test.js
// P-09 step 4a: voidSale. Mocks Prisma, the repo, the audit shim.
// Proves: own-sale within window, outside window denied for STAFF,
// PHARMACIST/MANAGER bypass window, already-voided rejected, stock restored
// once per line, reason validation.

process.env.JWT_SECRET = 'test-secret-0123456789abcdef0123456789abcdef-OK';

const mockTx = {
  sale: { update: jest.fn() },
  pharmacySetting: { findUnique: jest.fn() },
  $executeRaw: jest.fn(),
  $queryRaw: jest.fn(),
};
jest.mock('../src/core/database/prisma', () => ({
  $transaction: (fn) => fn(mockTx),
}));

jest.mock('../src/utils/audit-logger', () => ({
  createAuditLog: jest.fn().mockResolvedValue(undefined),
}));

const mockRepo = {
  restockMedication: jest.fn(),
  markSaleVoided: jest.fn(),
  getVoidWindowMinutes: jest.fn(),
  findSaleById: jest.fn(),
};
jest.mock('../src/domains/pharmacy/sales/pharmacy-sales.repository', () => mockRepo);

const { createAuditLog } = require('../src/utils/audit-logger');
const service = require('../src/domains/pharmacy/sales/pharmacy-sales.service');

const STAFF = { id: 42, pharmacyId: 7, role: 'STAFF', capabilities: ['pos.void'] };
const PHARMACIST = { id: 50, pharmacyId: 7, role: 'PHARMACIST', capabilities: ['pos.void'] };

function makeSale(overrides = {}) {
  return {
    id: 999,
    pharmacyId: 7,
    cashierId: 42,
    receiptNo: 123,
    status: 'COMPLETED',
    createdAt: new Date(),
    saleItems: [
      { medicationId: 100, quantity: 2, nameSnapshot: 'Paracetamol' },
      { medicationId: 101, quantity: 1, nameSnapshot: 'Ibuprofen' },
    ],
    ...overrides,
  };
}

beforeEach(() => {
  jest.clearAllMocks();
  mockRepo.getVoidWindowMinutes.mockResolvedValue(10);
  mockRepo.markSaleVoided.mockImplementation((_tx, id) =>
    Promise.resolve({ id, status: 'VOIDED', voidedAt: new Date(), voidReason: 'MISTAKE', receiptNo: 123 })
  );
});

describe('voidSale (P-09 step 4a)', () => {
  test('cashier voids own sale within window: stock restored once per line, audit in tx', async () => {
    mockRepo.findSaleById.mockResolvedValue(makeSale());

    const result = await service.voidSale({
      actor: STAFF,
      pharmacyId: 7,
      saleId: 999,
      reasonCode: 'MISTAKE',
      note: null,
    });

    expect(result.status).toBe('VOIDED');
    expect(mockRepo.restockMedication).toHaveBeenCalledTimes(2);
    expect(mockRepo.restockMedication).toHaveBeenNthCalledWith(1, mockTx, 7, 100, 2);
    expect(mockRepo.restockMedication).toHaveBeenNthCalledWith(2, mockTx, 7, 101, 1);
    expect(mockRepo.markSaleVoided).toHaveBeenCalledWith(mockTx, 999, 42, 'MISTAKE');
    const audit = createAuditLog.mock.calls.find((c) => c[0].action === 'pos.sale.voided');
    expect(audit).toBeDefined();
    expect(audit[0].tx).toBe(mockTx);
  });

  test('STAFF outside window: FORBIDDEN_CAPABILITY, no stock restored', async () => {
    const oldSale = makeSale({ createdAt: new Date(Date.now() - 11 * 60 * 1000) });
    mockRepo.findSaleById.mockResolvedValue(oldSale);

    await expect(
      service.voidSale({ actor: STAFF, pharmacyId: 7, saleId: 999, reasonCode: 'MISTAKE' })
    ).rejects.toMatchObject({ code: 'FORBIDDEN_CAPABILITY' });
    expect(mockRepo.restockMedication).not.toHaveBeenCalled();
  });

  test('STAFF cannot void another cashier\'s sale', async () => {
    mockRepo.findSaleById.mockResolvedValue(makeSale({ cashierId: 99 }));
    await expect(
      service.voidSale({ actor: STAFF, pharmacyId: 7, saleId: 999, reasonCode: 'MISTAKE' })
    ).rejects.toMatchObject({ code: 'FORBIDDEN_CAPABILITY' });
    expect(mockRepo.restockMedication).not.toHaveBeenCalled();
  });

  test('PHARMACIST voids another cashier\'s old sale (window bypassed)', async () => {
    const oldSale = makeSale({ cashierId: 99, createdAt: new Date(Date.now() - 60 * 60 * 1000) });
    mockRepo.findSaleById.mockResolvedValue(oldSale);
    const result = await service.voidSale({
      actor: PHARMACIST, pharmacyId: 7, saleId: 999, reasonCode: 'WRONG_ITEM',
    });
    expect(result.status).toBe('VOIDED');
    expect(mockRepo.restockMedication).toHaveBeenCalledTimes(2);
  });

  test('already-VOIDED sale: CONFLICT, no stock restored', async () => {
    mockRepo.findSaleById.mockResolvedValue(makeSale({ status: 'VOIDED' }));
    await expect(
      service.voidSale({ actor: PHARMACIST, pharmacyId: 7, saleId: 999, reasonCode: 'MISTAKE' })
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(mockRepo.restockMedication).not.toHaveBeenCalled();
  });

  test('reasonCode OTHER requires a note', async () => {
    mockRepo.findSaleById.mockResolvedValue(makeSale());
    await expect(
      service.voidSale({ actor: PHARMACIST, pharmacyId: 7, saleId: 999, reasonCode: 'OTHER' })
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
  });
});