'use strict';

jest.mock('expo-server-sdk', () => ({
  Expo: class {
    static isExpoPushToken() { return true; }
    chunkPushNotifications(m) { return [m]; }
    sendPushNotificationsAsync() { return Promise.resolve([]); }
  },
}));

jest.mock('../src/utils/audit-logger', () => ({ createAuditLog: jest.fn(async () => ({})) }));
jest.mock('../src/core/detection/evaluator', () => ({ evaluateInline: jest.fn(async () => []) }));
jest.mock('../src/domains/pharmacy/detection/alert.service', () => ({ deliver: jest.fn(async () => {}) }));
jest.mock('../src/utils/medicationAccessControl', () => ({
  canPharmacyAccessMedication: () => true,
  getPharmacyAccessInfo: () => ({}),
  buildMedicationWhereClause: () => ({}),
}));

jest.mock('../src/core/database/prisma', () => ({
  pharmacySetting: { findUnique: jest.fn(async () => ({ priceChangeCapPct: 30, adjustThresholdUnits: 20 })) },
  pharmacy: { findUnique: jest.fn(async () => ({ pharmacyType: 'RETAIL' })) },
  medication: { findUnique: jest.fn(async () => ({ id: 1 })) },
  $transaction: jest.fn(async (fn) => fn({
    pharmacySetting: { findUnique: jest.fn(async () => ({ adjustApprovalUnits: 100 })) },
    medicationAvailability: { create: jest.fn(), update: jest.fn() },
  })),
}));

jest.mock('../src/domains/pharmacy/medications/pharmacy-medications.repository', () => ({
  findInventoryRowForUpdate: jest.fn(async () => ({ stock: 100, price: 100 })),
  setStock: jest.fn(async () => {}),
  insertStockAdjustment: jest.fn(async () => ({ id: 1 })),
  insertPriceHistory: jest.fn(async () => {}),
  findMedicationInInventory: jest.fn(async () => ({
    pharmacyId: 1, medicationId: 1, stock: 100, price: 100,
    receivedDate: null, expiryDate: null, batchNumber: null,
    Medication: { brandName: 'A', Medication_MedicationIngredient: [] },
  })),
}));

const repoMock = require('../src/domains/pharmacy/medications/pharmacy-medications.repository');
const evaluatorMock = require('../src/core/detection/evaluator');
const alertMock = require('../src/domains/pharmacy/detection/alert.service');
const service = require('../src/domains/pharmacy/medications/pharmacy-medications.service');
const { ACTIONS } = require('../src/core/audit/catalogue');

const ACTOR = { id: 7, role: 'MANAGER', capabilities: ['inventory.price.edit', 'inventory.adjust'] };

beforeEach(() => {
  jest.clearAllMocks();
  evaluatorMock.evaluateInline.mockResolvedValue([]);
  repoMock.findInventoryRowForUpdate.mockResolvedValue({ stock: 100, price: 100 });
});

test('legacy PATCH price change over the cap fires price_manipulation', async () => {
  evaluatorMock.evaluateInline.mockResolvedValueOnce([
    { ruleId: 'price_manipulation', action: ACTIONS.DETECTION_PRICE_MANIPULATION, severity: 'warning', summary: 'x', detail: {} },
  ]);
  await service.updateOrCreateMedication({ pharmacyId: 1, medicationId: 1, price: 200, actor: ACTOR });
  expect(evaluatorMock.evaluateInline).toHaveBeenCalledWith(
    ['price_manipulation'],
    expect.objectContaining({
      event: expect.objectContaining({
        action: ACTIONS.INVENTORY_PRICE_CHANGED,
        payload: expect.objectContaining({ newPrice: 200 }),
      }),
    }),
  );
  expect(alertMock.deliver).toHaveBeenCalledTimes(1);
});

test('legacy PATCH with no price change does not fire', async () => {
  await service.updateOrCreateMedication({ pharmacyId: 1, medicationId: 1, price: 100, actor: ACTOR });
  expect(evaluatorMock.evaluateInline).not.toHaveBeenCalled();
});

test('negative stock adjustment fires stock_shrinkage', async () => {
  evaluatorMock.evaluateInline.mockResolvedValueOnce([
    { ruleId: 'stock_shrinkage', action: ACTIONS.DETECTION_STOCK_SHRINKAGE, severity: 'warning', summary: 'x', detail: {} },
  ]);
  await service.adjustStock({ actor: ACTOR, pharmacyId: 1, medicationId: 1, delta: -30, reasonCode: 'DAMAGED' });
  expect(evaluatorMock.evaluateInline).toHaveBeenCalledWith(['stock_shrinkage'], expect.anything());
  expect(alertMock.deliver).toHaveBeenCalledTimes(1);
});

test('a positive stock adjustment does not fire stock_shrinkage', async () => {
  await service.adjustStock({ actor: ACTOR, pharmacyId: 1, medicationId: 1, delta: 5, reasonCode: 'RETURNED' });
  expect(evaluatorMock.evaluateInline).not.toHaveBeenCalled();
});