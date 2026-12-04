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

jest.mock('../src/core/detection/evaluator', () => ({
  evaluateInline: jest.fn(async () => []),
}));

jest.mock('../src/domains/pharmacy/detection/alert.service', () => ({
  deliver: jest.fn(async () => {}),
}));

jest.mock('../src/core/database/prisma', () => ({
  $transaction: jest.fn(async (fn) => fn({})),
  pharmacy: { findUnique: jest.fn(async () => ({ pharmacyType: 'COMMUNITY' })) },
}));

jest.mock('../src/domains/pharmacy/settings/settings.service', () => ({
  getSettings: jest.fn(async () => ({ discountCapPct: 0 })),
}));

jest.mock('../src/domains/pharmacy/sales/pharmacy-sales.repository', () => ({
  lockInventoryRows: jest.fn(async () => ([
    { medicationId: 1, stock: 10, price: 100, expiryDate: null, prescriptionRequired: false, name: 'A' },
  ])),
  findSaleByIdempotencyKey: jest.fn(async () => null),
  decrementStockConditional: jest.fn(async () => 1),
  claimReceiptNumber: jest.fn(async () => 1),
  createSaleWithItems: jest.fn(async () => ({ id: 99 })),
}));

const auditMock = require('../src/utils/audit-logger');
const evaluatorMock = require('../src/core/detection/evaluator');
const alertMock = require('../src/domains/pharmacy/detection/alert.service');

const service = require('../src/domains/pharmacy/sales/pharmacy-sales.service');
const { ACTIONS } = require('../src/core/audit/catalogue');

const ACTOR = { id: 7, role: 'STAFF', capabilities: ['pos.sell'] };
const PHARMACY = 1;

function mismatchPayload() {
  return {
    items: [{ medicationId: 1, quantity: 1 }],
    paymentMethod: 'CASH',
    total: 999, // server expects ₦100 (row.price 100 -> 10000 kobo); ₦999 is a mismatch
  };
}
function okPayload() {
  return { items: [{ medicationId: 1, quantity: 1 }], paymentMethod: 'CASH' };
}

beforeEach(() => {
  jest.clearAllMocks();
  evaluatorMock.evaluateInline.mockResolvedValue([]);
});

test('mismatch writes POS_TOTAL_MISMATCH with details, and delivers a finding', async () => {
  evaluatorMock.evaluateInline.mockResolvedValueOnce([
    { ruleId: 'sale_integrity', action: ACTIONS.DETECTION_SALE_INTEGRITY, severity: 'warning', summary: 'x', detail: {} },
  ]);

  await expect(
    service.recordSale({ actor: ACTOR, pharmacyId: PHARMACY, payload: mismatchPayload() }),
  ).rejects.toMatchObject({ code: 'TOTAL_MISMATCH' });

  const auditCall = auditMock.createAuditLog.mock.calls.find(
    ([e]) => e.action === ACTIONS.POS_TOTAL_MISMATCH,
  );
  expect(auditCall).toBeDefined();
  expect(auditCall[0].details).toEqual(expect.objectContaining({ expected: 100, received: 999, medicationIds: [1], }));
  expect(alertMock.deliver).toHaveBeenCalledTimes(1);
});

test('a successful sale never writes the mismatch event or calls evaluateInline', async () => {
  const res = await service.recordSale({ actor: ACTOR, pharmacyId: PHARMACY, payload: okPayload() });
  expect(res.replayed).toBe(false);
  expect(auditMock.createAuditLog.mock.calls.some(
    ([e]) => e.action === ACTIONS.POS_TOTAL_MISMATCH,
  )).toBe(false);
  expect(evaluatorMock.evaluateInline).not.toHaveBeenCalled();
});

test('a throwing detection layer does not swallow the 409', async () => {
  evaluatorMock.evaluateInline.mockRejectedValueOnce(new Error('boom'));
  await expect(
    service.recordSale({ actor: ACTOR, pharmacyId: PHARMACY, payload: mismatchPayload() }),
  ).rejects.toMatchObject({ code: 'TOTAL_MISMATCH' });
});