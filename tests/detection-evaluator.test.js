'use strict';

jest.mock('expo-server-sdk', () => ({
  Expo: class {
    static isExpoPushToken() { return true; }
    chunkPushNotifications(m) { return [m]; }
    sendPushNotificationsAsync() { return Promise.resolve([]); }
  },
}));

jest.mock('../src/core/database/prisma', () => ({
  auditEvent: { findMany: jest.fn(async () => []) },
  sale: { findMany: jest.fn(async () => []) },
  stockAdjustment: { findMany: jest.fn(async () => []) },
  pharmacyUser: { findMany: jest.fn(async () => []) },
}));

const prismaMock = require('../src/core/database/prisma');


const { evaluateInline, evaluateRollup, redact, managersOf } = require('../src/core/detection/evaluator');
const { ACTIONS } = require('../src/core/audit/catalogue');

beforeEach(() => {
  jest.clearAllMocks();
});

test('redact strips secrets from payloads', () => {
  const out = redact({ pin: '1234', nested: { accountNumber: '0123456789', ok: 1 } });
  expect(out.pin).toBe('[redacted]');
  expect(out.nested.accountNumber).toBe('[redacted]');
  expect(out.nested.ok).toBe(1);
});

test('lazy helpers: a rule that touches nothing triggers no query', async () => {
  await evaluateInline(['brute_force'], { pharmacyId: 1, throttle: { count: 1 } });
  expect(prismaMock.auditEvent.findMany).not.toHaveBeenCalled();
  expect(prismaMock.sale.findMany).not.toHaveBeenCalled();
});

test('a rule that throws does not break the run', async () => {
  const { byId } = require('../src/core/detection/rules');
  const original = byId.brute_force.evaluate;
  byId.brute_force.evaluate = () => { throw new Error('boom'); };
  try {
    const out = await evaluateInline(['brute_force', 'sale_integrity'], {
      pharmacyId: 1,
      throttle: { count: 100 },
      event: null,
    });
    expect(out.find(f => f.ruleId === 'brute_force')).toBeUndefined();
  } finally {
    byId.brute_force.evaluate = original;
  }
});

test('managersOf returns active manager ids', async () => {
  prismaMock.pharmacyUser.findMany.mockResolvedValueOnce([{ id: 4 }, { id: 9 }]);
  await expect(managersOf(1)).resolves.toEqual([4, 9]);
  expect(prismaMock.pharmacyUser.findMany).toHaveBeenCalledWith(
    expect.objectContaining({ where: { pharmacyId: 1, role: 'MANAGER', status: 'ACTIVE' } }),
  );
});

test('evaluateInline returns findings with catalogue-backed actions', async () => {
  prismaMock.auditEvent.findMany.mockResolvedValueOnce([
    { action: ACTIONS.ORDER_CANCELLED, occurredAt: new Date(), actorId: '7', after: {} },
    { action: ACTIONS.ORDER_CANCELLED, occurredAt: new Date(), actorId: '7', after: {} },
    { action: ACTIONS.ORDER_CANCELLED, occurredAt: new Date(), actorId: '7', after: {} },
    { action: ACTIONS.ORDER_CANCELLED, occurredAt: new Date(), actorId: '7', after: {} },
    { action: ACTIONS.ORDER_CANCELLED, occurredAt: new Date(), actorId: '7', after: {} },
  ]);
  const findings = await evaluateInline(['bulk_cancellation'], { pharmacyId: 1 });
  expect(findings).toHaveLength(1);
  expect(findings[0].action).toBe(ACTIONS.DETECTION_BULK_CANCELLATION);
});

test('evaluateRollup drives void_discount_abuse', async () => {
  prismaMock.sale.findMany.mockResolvedValueOnce(
    Array.from({ length: 25 }, (_, i) => ({
      id: i, cashierId: 1, totalKobo: 100, discountKobo: 0,
      status: i < 5 ? 'VOIDED' : 'COMPLETED', createdAt: new Date(),
    })),
  );
  const findings = await evaluateRollup(['void_discount_abuse'], { pharmacyId: 1 });
  expect(findings).toHaveLength(1);
  expect(findings[0].ruleId).toBe('void_discount_abuse');
});