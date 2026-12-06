process.env.JWT_SECRET = 'test-secret-0123456789abcdef0123456789abcdef-OK';

const mockTx = {
  medicationAvailability: { create: jest.fn(), update: jest.fn() },
  pharmacySetting: { findUnique: jest.fn() },
};
jest.mock('../src/core/database/prisma', () => ({
  $transaction: (fn) => fn(mockTx),
  pharmacy: { findUnique: jest.fn() },
  medication: { findUnique: jest.fn() },
}));

jest.mock('../src/utils/audit-logger', () => ({
  createAuditLog: jest.fn().mockResolvedValue(undefined),
}));

const mockRepo = {
  findInventoryRowForUpdate: jest.fn(),
  insertPriceHistory: jest.fn(),
  setArchived: jest.fn(),
  findMedicationInInventory: jest.fn(),
  insertStockAdjustment: jest.fn(),
  setStock: jest.fn(),
  getInventoryStats: jest.fn().mockResolvedValue([0,0,0,0,[]]),
  upsertMedicationInInventory: jest.fn(),
  deleteMedicationFromInventory: jest.fn(),
};
jest.mock('../src/domains/pharmacy/medications/pharmacy-medications.repository', () => mockRepo);

const { createAuditLog } = require('../src/utils/audit-logger');
const service = require('../src/domains/pharmacy/medications/pharmacy-medications.service');

const PHARM = { id: 30, pharmacyId: 7, role: 'PHARMACIST' };
const MGR = { id: 40, pharmacyId: 7, role: 'MANAGER' };

describe('changePrice (P-10)', () => {
  beforeEach(() => jest.clearAllMocks());

  test('writes PriceHistory + audit on change', async () => {
    mockRepo.findInventoryRowForUpdate.mockResolvedValue({ medicationId: 100, price: 100, stock: 5 });
    mockRepo.insertPriceHistory.mockResolvedValue({ id: 1 });
    const r = await service.changePrice({
      actor: MGR, pharmacyId: 7, medicationId: 100, newPrice: 150, reason: 'supplier',
    });
    expect(r.changed).toBe(true);
    expect(mockRepo.insertPriceHistory).toHaveBeenCalledWith(mockTx, {
      medicationId: 100, oldPrice: 100, newPrice: 150, changedById: 40, pharmacyId: 7,
    });
    expect(mockTx.medicationAvailability.update).toHaveBeenCalledWith({
      where: { medicationId_pharmacyId: { medicationId: 100, pharmacyId: 7 } },
      data: { price: 150 },
    });
    expect(createAuditLog.mock.calls.find(c => c[0].action === 'inventory.price.changed')).toBeDefined();
  });

  test('same price: changed=false, no write', async () => {
    mockRepo.findInventoryRowForUpdate.mockResolvedValue({ medicationId: 100, price: 100, stock: 5 });
    const r = await service.changePrice({
      actor: MGR, pharmacyId: 7, medicationId: 100, newPrice: 100, reason: 'check',
    });
    expect(r.changed).toBe(false);
    expect(mockRepo.insertPriceHistory).not.toHaveBeenCalled();
  });

  test('non-positive price: VALIDATION_ERROR', async () => {
    await expect(service.changePrice({
      actor: MGR, pharmacyId: 7, medicationId: 100, newPrice: 0, reason: 'free',
    })).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
  });

  test('missing reason: VALIDATION_ERROR', async () => {
    await expect(service.changePrice({
      actor: MGR, pharmacyId: 7, medicationId: 100, newPrice: 150, reason: '',
    })).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
  });
});

describe('archiveMedication (P-10)', () => {
  beforeEach(() => jest.clearAllMocks());

  test('PHARMACIST may archive zero-stock line', async () => {
    mockRepo.findInventoryRowForUpdate.mockResolvedValue({ medicationId: 100, stock: 0 });
    mockRepo.setArchived.mockResolvedValue({});
    const r = await service.archiveMedication({ actor: PHARM, pharmacyId: 7, medicationId: 100 });
    expect(r.archived).toBe(true);
    expect(mockRepo.setArchived).toHaveBeenCalledWith(mockTx, 7, 100, 30);
  });

  test('PHARMACIST cannot archive line with stock', async () => {
    mockRepo.findInventoryRowForUpdate.mockResolvedValue({ medicationId: 100, stock: 5 });
    await expect(service.archiveMedication({ actor: PHARM, pharmacyId: 7, medicationId: 100 }))
      .rejects.toMatchObject({ code: 'FORBIDDEN_CAPABILITY' });
    expect(mockRepo.setArchived).not.toHaveBeenCalled();
  });

  test('MANAGER may archive with stock', async () => {
    mockRepo.findInventoryRowForUpdate.mockResolvedValue({ medicationId: 100, stock: 5 });
    mockRepo.setArchived.mockResolvedValue({});
    const r = await service.archiveMedication({ actor: MGR, pharmacyId: 7, medicationId: 100 });
    expect(r.archived).toBe(true);
  });

  test('already archived: CONFLICT', async () => {
    mockRepo.findInventoryRowForUpdate.mockResolvedValue({ medicationId: 100, stock: 0, archivedAt: new Date() });
    await expect(service.archiveMedication({ actor: MGR, pharmacyId: 7, medicationId: 100 }))
      .rejects.toMatchObject({ code: 'CONFLICT' });
  });
});