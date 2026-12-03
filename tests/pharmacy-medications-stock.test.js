// tests/pharmacy-medications-stock.test.js
// P-10 step 2b-1: receiveStock, adjustStock, approveAdjustment.
// Mocks Prisma, the repository, and the audit shim.

process.env.JWT_SECRET = 'test-secret-0123456789abcdef0123456789abcdef-OK';

const mockTx = {
  medicationAvailability: { create: jest.fn(), update: jest.fn() },
  stockAdjustment: { update: jest.fn() },
  pharmacySetting: { findUnique: jest.fn() },
  $queryRaw: jest.fn(),
};
jest.mock('../src/core/database/prisma', () => ({
  $transaction: (fn) => fn(mockTx),
  medication: { findUnique: jest.fn() },
}));

jest.mock('../src/utils/audit-logger', () => ({
  createAuditLog: jest.fn().mockResolvedValue(undefined),
}));

const mockRepo = {
  findInventoryRowForUpdate: jest.fn(),
  insertStockAdjustment: jest.fn(),
  setStock: jest.fn(),
  findPendingAdjustment: jest.fn(),
  applyApprovedAdjustment: jest.fn(),
};
jest.mock('../src/domains/pharmacy/medications/pharmacy-medications.repository', () => mockRepo);

// Stub the other repository functions used by the pre-existing methods, so
// importing the service doesn't blow up if those functions are called.
Object.assign(mockRepo, {
  getInventoryStats: jest.fn().mockResolvedValue([0, 0, 0, 0, []]),
  upsertMedicationInInventory: jest.fn(),
  findMedicationInInventory: jest.fn(),
  deleteMedicationFromInventory: jest.fn(),
});

const { createAuditLog } = require('../src/utils/audit-logger');
const service = require('../src/domains/pharmacy/medications/pharmacy-medications.service');

const TECH = { id: 20, pharmacyId: 7, role: 'TECHNICIAN' };
const PHARM = { id: 30, pharmacyId: 7, role: 'PHARMACIST' };
const MGR = { id: 40, pharmacyId: 7, role: 'MANAGER' };

function reset() {
  jest.clearAllMocks();
  mockTx.pharmacySetting.findUnique.mockResolvedValue({ adjustApprovalUnits: 100 });
}

describe('receiveStock (P-10)', () => {
  beforeEach(reset);

  test('new row: creates with quantity, adjustment before=0 after=q', async () => {
    mockRepo.findInventoryRowForUpdate.mockResolvedValue(null);
    mockRepo.insertStockAdjustment.mockResolvedValue({ id: 1 });
    const r = await service.receiveStock({
      actor: TECH, pharmacyId: 7, medicationId: 100, quantity: 5, batchNumber: 'B1',
    });
    expect(mockTx.medicationAvailability.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ pharmacyId: 7, medicationId: 100, stock: 5, batchNumber: 'B1' }),
    });
    expect(mockRepo.insertStockAdjustment).toHaveBeenCalledWith(mockTx, expect.objectContaining({
      before: 0, after: 5, delta: 5, reasonCode: 'RECEIVED', status: 'APPLIED',
    }));
    expect(r.stockAfter).toBe(5);
    const audit = createAuditLog.mock.calls.find(c => c[0].action === 'inventory.received');
    expect(audit).toBeDefined();
  });

  test('existing row: before=N, after=N+q, stock set once', async () => {
    mockRepo.findInventoryRowForUpdate.mockResolvedValue({ medicationId: 100, stock: 3, price: 10 });
    mockRepo.insertStockAdjustment.mockResolvedValue({ id: 1 });
    const r = await service.receiveStock({
      actor: TECH, pharmacyId: 7, medicationId: 100, quantity: 4,
    });
    expect(mockRepo.setStock).toHaveBeenCalledWith(mockTx, 7, 100, 7);
    expect(mockRepo.insertStockAdjustment).toHaveBeenCalledWith(mockTx, expect.objectContaining({
      before: 3, after: 7, delta: 4,
    }));
    expect(r.stockAfter).toBe(7);
  });

  test('non-positive quantity throws VALIDATION_ERROR', async () => {
    await expect(service.receiveStock({
      actor: TECH, pharmacyId: 7, medicationId: 100, quantity: 0,
    })).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    expect(mockRepo.findInventoryRowForUpdate).not.toHaveBeenCalled();
  });
});

describe('adjustStock (P-10)', () => {
  beforeEach(reset);

  test('small negative delta applies immediately', async () => {
    mockRepo.findInventoryRowForUpdate.mockResolvedValue({ medicationId: 100, stock: 20 });
    mockRepo.insertStockAdjustment.mockResolvedValue({ id: 2 });
    const r = await service.adjustStock({
      actor: PHARM, pharmacyId: 7, medicationId: 100, delta: -5, reasonCode: 'DAMAGED',
    });
    expect(mockRepo.setStock).toHaveBeenCalledWith(mockTx, 7, 100, 15);
    expect(r.stockAfter).toBe(15);
    const audit = createAuditLog.mock.calls.find(c => c[0].action === 'inventory.adjusted');
    expect(audit).toBeDefined();
  });

  test('would go negative: VALIDATION_ERROR', async () => {
    mockRepo.findInventoryRowForUpdate.mockResolvedValue({ medicationId: 100, stock: 3 });
    await expect(service.adjustStock({
      actor: PHARM, pharmacyId: 7, medicationId: 100, delta: -10, reasonCode: 'LOST',
    })).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    expect(mockRepo.setStock).not.toHaveBeenCalled();
  });

  test('above approval threshold: creates PENDING_APPROVAL, throws APPROVAL_REQUIRED, no stock change', async () => {
    mockRepo.findInventoryRowForUpdate.mockResolvedValue({ medicationId: 100, stock: 200 });
    mockRepo.insertStockAdjustment.mockResolvedValue({ id: 3 });
    await expect(service.adjustStock({
      actor: PHARM, pharmacyId: 7, medicationId: 100, delta: -150, reasonCode: 'THEFT',
    })).rejects.toMatchObject({ code: 'APPROVAL_REQUIRED' });
    expect(mockRepo.setStock).not.toHaveBeenCalled();
    expect(mockRepo.insertStockAdjustment).toHaveBeenCalledWith(mockTx, expect.objectContaining({
      status: 'PENDING_APPROVAL',
    }));
    // No audit yet — audit fires on approval
    expect(createAuditLog).not.toHaveBeenCalled();
  });

  test('RECEIVED is not a valid adjustStock reason (receiveStock is the route)', async () => {
    await expect(service.adjustStock({
      actor: PHARM, pharmacyId: 7, medicationId: 100, delta: 5, reasonCode: 'RECEIVED',
    })).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
  });
});

describe('approveAdjustment (P-10)', () => {
  beforeEach(reset);

  test('applies the pending delta and marks APPLIED', async () => {
    mockRepo.findPendingAdjustment.mockResolvedValue({
      id: 3, pharmacyId: 7, medicationId: 100, delta: -150, status: 'PENDING_APPROVAL',
    });
    mockRepo.findInventoryRowForUpdate.mockResolvedValue({ medicationId: 100, stock: 200 });
    mockRepo.applyApprovedAdjustment.mockResolvedValue({ id: 3, status: 'APPLIED' });

    const r = await service.approveAdjustment({ actor: MGR, pharmacyId: 7, adjustmentId: 3 });
    expect(mockRepo.setStock).toHaveBeenCalledWith(mockTx, 7, 100, 50);
    expect(mockTx.stockAdjustment.update).toHaveBeenCalledWith({
      where: { id: 3 },
      data: { before: 200, after: 50 },
    });
    expect(r.stockAfter).toBe(50);
    const audit = createAuditLog.mock.calls.find(c => c[0].action === 'inventory.adjustment.approved');
    expect(audit).toBeDefined();
  });

  test('would go negative at approval time: CONFLICT, no stock change', async () => {
    mockRepo.findPendingAdjustment.mockResolvedValue({
      id: 3, pharmacyId: 7, medicationId: 100, delta: -150,
    });
    mockRepo.findInventoryRowForUpdate.mockResolvedValue({ medicationId: 100, stock: 10 });
    await expect(service.approveAdjustment({ actor: MGR, pharmacyId: 7, adjustmentId: 3 }))
      .rejects.toMatchObject({ code: 'CONFLICT' });
    expect(mockRepo.setStock).not.toHaveBeenCalled();
  });

  test('adjustment not found or not pending: NOT_FOUND', async () => {
    mockRepo.findPendingAdjustment.mockResolvedValue(null);
    await expect(service.approveAdjustment({ actor: MGR, pharmacyId: 7, adjustmentId: 999 }))
      .rejects.toMatchObject({ code: 'NOT_FOUND' });
  });
});