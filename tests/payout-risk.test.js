'use strict';

jest.mock('expo-server-sdk', () => ({
  Expo: class {
    static isExpoPushToken() { return true; }
    chunkPushNotifications(m) { return [m]; }
    sendPushNotificationsAsync() { return Promise.resolve([]); }
  },
}));

jest.mock('axios', () => ({
  post: jest.fn(async () => ({ data: { status: true, data: { transfer_code: 'TRF_1' } } })),
}));

jest.mock('../src/core/detection/evaluator', () => ({ evaluateInline: jest.fn(async () => []) }));
jest.mock('../src/domains/pharmacy/detection/alert.service', () => ({ deliver: jest.fn(async () => {}) }));
jest.mock('../src/utils/audit-logger', () => ({
  createAuditLog: jest.fn(async () => ({})),
  ENTITY_TYPES: { PAYOUT: 'Payout', Order: 'Order' },
}));

jest.mock('../src/domains/pharmacy/banking/pharmacy-banking.service', () => ({
  getEffectiveRecipient: jest.fn(),
  runPayoutRiskDetection: jest.fn(async () => {}),
}));

jest.mock('../src/domains/pharmacy/banking/pharmacy-banking.repository', () => ({
  findOpenBankChange: jest.fn(async () => null),
}));

jest.mock('../src/domains/pharmacy/payouts/pharmacy-payouts.repository', () => ({
  createPayout: jest.fn(async () => ({ id: 1 })),
  findOrdersReadyForPayout: jest.fn(async () => []),
  findPayoutByReference: jest.fn(async () => null),
  getPayoutHistory: jest.fn(async () => ({ payouts: [], total: 0 })),
  getPayoutSummary: jest.fn(async () => ({})),
  updateOrdersPayoutStatus: jest.fn(async () => ({})),
  updatePayoutStatus: jest.fn(async () => ({})),
}));

jest.mock('../src/core/database/prisma', () => {
  const tx = {
    payout: { update: jest.fn(async () => ({})) },
    order: { updateMany: jest.fn(async () => ({ count: 1 })) },
  };
  return {
    pharmacy: { findUnique: jest.fn(async () => ({ id: 1, name: 'Acme Pharmacy' })) },
    payout: {
      findUnique: jest.fn(async () => ({
        id: 99, pharmacyId: 1, amount: 5000, status: 'FAILED',
        Pharmacy: { name: 'Acme Pharmacy' },
      })),
      update: jest.fn(async () => ({})),
    },
    order: { findMany: jest.fn(async () => []) },
    $transaction: jest.fn(async (fn) => fn(tx)),
    __tx: tx,
  };
});

const axios = require('axios');
const auditMock = require('../src/utils/audit-logger');
const bankingServiceMock = require('../src/domains/pharmacy/banking/pharmacy-banking.service');
const bankingRepoMock = require('../src/domains/pharmacy/banking/pharmacy-banking.repository');
const service = require('../src/domains/pharmacy/payouts/pharmacy-payouts.service');
const { ACTIONS } = require('../src/core/audit/catalogue');

const getEffectiveRecipientMock = bankingServiceMock.getEffectiveRecipient;
const openChangeMock = bankingRepoMock.findOpenBankChange;

beforeEach(() => {
  jest.clearAllMocks();
  getEffectiveRecipientMock.mockReset();
  openChangeMock.mockReset();
  openChangeMock.mockResolvedValue(null);
  axios.post.mockResolvedValue({ data: { status: true, data: { transfer_code: 'TRF_1' } } });
});

test('REVIEW with no active destination: held, no transfer, PAYOUT_HELD', async () => {
  getEffectiveRecipientMock.mockResolvedValue({
    recipientCode: null, bankReviewRequired: true, held: true,
  });
  openChangeMock.mockResolvedValue({ id: 5, status: 'REVIEW' });

  let threw = false;
  try {
    await service.retryFailedPayout(99);
  } catch (err) {
    threw = true;
    expect(err.message).toMatch(/held/i);
  }
  expect(threw).toBe(true);
  expect(axios.post).not.toHaveBeenCalled();
  const heldCall = auditMock.createAuditLog.mock.calls.find(
    ([e]) => e.action === ACTIONS.PAYOUT_HELD,
  );
  expect(heldCall).toBeDefined();
});

test('pending change with an active old destination pays the OLD recipient', async () => {
  getEffectiveRecipientMock.mockResolvedValue({
    recipientCode: 'RCP_OLD', bankReviewRequired: false, held: false,
  });
  openChangeMock.mockResolvedValue({ id: 7, status: 'PENDING' });

  await service.retryFailedPayout(99);

  expect(axios.post).toHaveBeenCalled();
  const [, body] = axios.post.mock.calls[0];
  expect(body.recipient).toBe('RCP_OLD');
});

test('clean pharmacy: pays the effective recipient, no PAYOUT_HELD', async () => {
  getEffectiveRecipientMock.mockResolvedValue({
    recipientCode: 'RCP_CLEAN', bankReviewRequired: false, held: false,
  });

  await service.retryFailedPayout(99);

  const [, body] = axios.post.mock.calls[0];
  expect(body.recipient).toBe('RCP_CLEAN');
  expect(auditMock.createAuditLog.mock.calls.some(
    ([e]) => e.action === ACTIONS.PAYOUT_HELD,
  )).toBe(false);
});