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
  ENTITY_TYPES: { ORDER: 'Order' },
}));
jest.mock('../src/core/detection/evaluator', () => ({ evaluateInline: jest.fn(async () => []) }));
jest.mock('../src/domains/pharmacy/detection/alert.service', () => ({ deliver: jest.fn(async () => {}) }));
jest.mock('../src/core/context/actor-context', () => ({
  currentActor: () => ({ type: 'pharmacy_user', id: 7, pharmacyId: 1, role: 'MANAGER' }),
}));

const evaluatorMock = require('../src/core/detection/evaluator');
const alertMock = require('../src/domains/pharmacy/detection/alert.service');
const { ACTIONS } = require('../src/core/audit/catalogue');
const { byId } = require('../src/core/detection/rules');

const NOW = new Date();

function ctxWith(actions) {
  return {
    now: NOW,
    pharmacyId: 1,
    actor: { id: 7, role: 'MANAGER', label: 'user:7' },
    settings: null,
    event: null,
    throttle: null,
    recentEvents: actions.map(a => ({ action: a, occurredAt: NOW, actorId: '7', payload: {} })),
    recentSales: [],
    recentAdjustments: [],
  };
}

beforeEach(() => {
  jest.clearAllMocks();
  evaluatorMock.evaluateInline.mockResolvedValue([]);
});

test('five pharmacy cancellations in the window fire', () => {
  const f = byId.bulk_cancellation.evaluate(ctxWith(Array(5).fill(ACTIONS.PHARMACY_ORDER_CANCELLED)));
  expect(f).not.toBeNull();
  expect(f.action).toBe(ACTIONS.DETECTION_BULK_CANCELLATION);
});

test('four do not fire', () => {
  const f = byId.bulk_cancellation.evaluate(ctxWith(Array(4).fill(ACTIONS.PHARMACY_ORDER_CANCELLED)));
  expect(f).toBeNull();
});

test('rejections count toward the same threshold', () => {
  const acts = [
    ACTIONS.PHARMACY_ORDER_REJECTED,
    ACTIONS.PHARMACY_ORDER_REJECTED,
    ACTIONS.PHARMACY_ORDER_CANCELLED,
    ACTIONS.PHARMACY_ORDER_CANCELLED,
    ACTIONS.PHARMACY_ORDER_REJECTED,
  ];
  expect(byId.bulk_cancellation.evaluate(ctxWith(acts))).not.toBeNull();
});