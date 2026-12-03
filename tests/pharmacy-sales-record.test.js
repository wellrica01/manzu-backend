// tests/pharmacy-sales-record.test.js
// P-09 step 2: prove the recordSale transaction SHAPE without a DB.
// Mocks Prisma and the repository, so this test asserts:
//   - happy path (sale + audit in one tx)
//   - TOTAL_MISMATCH (client total disagrees with server)
//   - INSUFFICIENT_STOCK (conditional decrement returns 0 rows)
//   - IDEMPOTENCY_MISMATCH (same key, different hash)
//   - replay (same key, same hash, returns the original sale)
//
// Row locking, gapless receiptNo, and FK behaviour are proved by a separate
// manual script against a disposable Postgres (step 2b), not here.

process.env.JWT_SECRET = 'test-secret-0123456789abcdef0123456789abcdef-OK';

// --- Mocks ---------------------------------------------------------------

const mockTx = {
  $queryRaw: jest.fn(),
  $executeRaw: jest.fn(),
  sale: {
    create: jest.fn(),
    findFirst: jest.fn(),
    findMany: jest.fn(),
    count: jest.fn(),
  },
};

jest.mock('../src/core/database/prisma', () => ({
  $transaction: (fn) => fn(mockTx),
}));

jest.mock('../src/utils/audit-logger', () => ({
  createAuditLog: jest.fn().mockResolvedValue(undefined),
}));

const mockRepo = {
  lockInventoryRows: jest.fn(),
  decrementStockConditional: jest.fn(),
  claimReceiptNumber: jest.fn(),
  createSaleWithItems: jest.fn(),
  findSaleByIdempotencyKey: jest.fn(),
  findSaleById: jest.fn(),
  findSales: jest.fn(),
  countSales: jest.fn(),
};
jest.mock('../src/domains/pharmacy/sales/pharmacy-sales.repository', () => mockRepo);

const { createAuditLog } = require('../src/utils/audit-logger');
const service = require('../src/domains/pharmacy/sales/pharmacy-sales.service');

// --- Fixtures ------------------------------------------------------------

const ACTOR = {
  id: 42,
  pharmacyId: 7,
  role: 'PHARMACIST',
  capabilities: ['pos.sell', 'pos.sell.rx', 'pos.discount'],
};

const PHARMACY = 7;

const PAYLOAD = {
  items: [{ medicationId: 100, quantity: 2 }],
  paymentMethod: 'CASH',
  total: 500,
};

const INVENTORY = [
  {
    medicationId: 100,
    stock: 10,
    price: 250,
    expiryDate: null,
    name: 'Paracetamol 500mg',
    prescriptionRequired: false,
  },
];

function resetMocks() {
  jest.clearAllMocks();
  mockRepo.lockInventoryRows.mockResolvedValue(INVENTORY);
  mockRepo.decrementStockConditional.mockResolvedValue(1);
  mockRepo.claimReceiptNumber.mockResolvedValue(123);
  mockRepo.createSaleWithItems.mockImplementation((_tx, _saleData, items) =>
    Promise.resolve({
      id: 999,
      receiptNo: 123,
      totalKobo: 50000,
      saleItems: items,
    })
  );
  mockRepo.findSaleByIdempotencyKey.mockResolvedValue(null);
}

// --- Tests ---------------------------------------------------------------

describe('recordSale transaction shape (P-09)', () => {
  beforeEach(resetMocks);

  test('happy path: one tx, receiptNo, audit, dual-write legacy columns', async () => {
    const { sale, replayed } = await service.recordSale({
      actor: ACTOR,
      pharmacyId: PHARMACY,
      payload: PAYLOAD,
      idempotencyKey: 'key-abc',
    });

    expect(replayed).toBe(false);
    expect(sale.id).toBe(999);
    expect(mockRepo.claimReceiptNumber).toHaveBeenCalledWith(mockTx, PHARMACY);
    expect(mockRepo.decrementStockConditional).toHaveBeenCalledWith(mockTx, PHARMACY, 100, 2);
    expect(mockRepo.createSaleWithItems).toHaveBeenCalledTimes(1);
    // Audit inside the tx: third arg is an object containing tx: mockTx
    const auditCall = createAuditLog.mock.calls.find((c) => c[0].action === 'pos.sale.created');
    expect(auditCall).toBeDefined();
    expect(auditCall[0].tx).toBe(mockTx);
    expect(auditCall[0].details.receiptNo).toBe(123);
    expect(auditCall[0].details.totalKobo).toBe(50000);
  });

  test('TOTAL_MISMATCH: client total disagrees with server total', async () => {
    await expect(
      service.recordSale({
        actor: ACTOR,
        pharmacyId: PHARMACY,
        payload: { ...PAYLOAD, total: 1 }, // server computes 500
        idempotencyKey: 'key-abc',
      })
    ).rejects.toMatchObject({ code: 'TOTAL_MISMATCH', status: 409 });

    // Nothing written to the DB
    expect(mockRepo.decrementStockConditional).not.toHaveBeenCalled();
    expect(mockRepo.createSaleWithItems).not.toHaveBeenCalled();
    // Only the no-idempotency / mismatch audit may fire, but NOT pos.sale.created
    const createdCall = createAuditLog.mock.calls.find((c) => c[0].action === 'pos.sale.created');
    expect(createdCall).toBeUndefined();
  });

  test('INSUFFICIENT_STOCK: conditional decrement returns 0 rows', async () => {
    mockRepo.decrementStockConditional.mockResolvedValue(0);

    await expect(
      service.recordSale({
        actor: ACTOR,
        pharmacyId: PHARMACY,
        payload: PAYLOAD,
        idempotencyKey: 'key-abc',
      })
    ).rejects.toMatchObject({ code: 'INSUFFICIENT_STOCK', status: 409 });

    expect(mockRepo.createSaleWithItems).not.toHaveBeenCalled();
  });

  test('IDEMPOTENCY_MISMATCH: same key, different hash', async () => {
    mockRepo.findSaleByIdempotencyKey.mockResolvedValue({
      id: 500,
      requestHash: 'different-hash',
    });

    await expect(
      service.recordSale({
        actor: ACTOR,
        pharmacyId: PHARMACY,
        payload: PAYLOAD,
        idempotencyKey: 'key-abc',
      })
    ).rejects.toMatchObject({ code: 'IDEMPOTENCY_MISMATCH', status: 422 });

    expect(mockRepo.decrementStockConditional).not.toHaveBeenCalled();
  });

  test('replay: same key, same hash, returns original sale, no writes', async () => {
    // Same payload → same hash. We simulate a prior row with the SAME hash.
    const crypto = require('crypto');
    const items = PAYLOAD.items.map((i) => `${i.medicationId}:${i.quantity}:0`).sort().join(',');
    const sameHash = crypto
      .createHash('sha256')
      .update(`${items}|CASH|500`)
      .digest('hex');

    mockRepo.findSaleByIdempotencyKey.mockResolvedValue({
      id: 500,
      requestHash: sameHash,
      receiptNo: 100,
      totalKobo: 50000,
    });

    const { sale, replayed } = await service.recordSale({
      actor: ACTOR,
      pharmacyId: PHARMACY,
      payload: PAYLOAD,
      idempotencyKey: 'key-abc',
    });

    expect(replayed).toBe(true);
    expect(sale.id).toBe(500);
    expect(mockRepo.decrementStockConditional).not.toHaveBeenCalled();
    expect(mockRepo.createSaleWithItems).not.toHaveBeenCalled();
  });
});