'use strict';
process.env.NODE_ENV = 'test';

const mockOrders = { fetchOrderById: jest.fn(), updateOrderStatus: jest.fn(), bulkUpdateOrderStatus: jest.fn() };
const mockMeds = {
  updateOrCreateMedication: jest.fn(), archiveMedication: jest.fn(), receiveStock: jest.fn(),
  adjustStock: jest.fn(), approveAdjustment: jest.fn(),
};
const mockSales = { voidSale: jest.fn(), refundSale: jest.fn(), lookupSale: jest.fn() };
const mockBanking = { cancelBankChange: jest.fn() };
const mockAuthSvc = {
  editPharmacyUser: jest.fn(), deletePharmacyUser: jest.fn(), createInvite: jest.fn(),
  suspendPharmacyUser: jest.fn(), reactivatePharmacyUser: jest.fn(), resetPharmacyUserPin: jest.fn(),
  transferManager: jest.fn(),
};
const mockDevices = {
  listOwnDevices: jest.fn(), revokeOwnDevice: jest.fn(), listTeamDevices: jest.fn(),
  approveDevice: jest.fn(), denyDevice: jest.fn(),
};

jest.mock('../src/core/database/prisma', () => ({}));
jest.mock('../src/middleware/auth', () => ({
  authenticatePharmacy: (req, res, next) => {
    req.user = { userId: 1, pharmacyId: 100, role: 'MANAGER', capabilities: [] };
    next();
  },
  authorizeRoles: () => (req, res, next) => next(),
}));
jest.mock('../src/core/authz/require-capability', () => ({ requireCapability: () => (req, res, next) => next() }));
jest.mock('../src/core/authz/require-stepup', () => ({ requireStepUp: () => (req, res, next) => next() }));
jest.mock('../src/core/authz/check-capability', () => ({ checkCapability: () => true }));
jest.mock('../src/middleware/rate-limiting', () => ({
  authLimiter: (req, res, next) => next(), registerLimiter: (req, res, next) => next(),
}));

jest.mock('../src/domains/pharmacy/orders/pharmacy-orders.service', () => mockOrders);
jest.mock('../src/domains/pharmacy/medications/pharmacy-medications.service', () => mockMeds);
jest.mock('../src/domains/pharmacy/sales/pharmacy-sales.service', () => mockSales);
jest.mock('../src/domains/pharmacy/users/pharmacy-users.service', () => ({}));
jest.mock('../src/domains/pharmacy/profile/pharmacy-profile.service', () => ({}));
jest.mock('../src/domains/pharmacy/analytics/pharmacy-analytics.service', () => ({}));
jest.mock('../src/domains/pharmacy/dashboard/pharmacy-dashboard.service', () => ({}));
jest.mock('../src/domains/pharmacy/banking/pharmacy-banking.service', () => mockBanking);
jest.mock('../src/domains/pharmacy/payouts/pharmacy-payouts.service', () => ({}));
jest.mock('../src/domains/pharmacy/push/push.service', () => ({}));
jest.mock('../src/domains/pharmacy/settings/settings.service', () => ({}));
jest.mock('../src/domains/pharmacy/devices/devices.service', () => mockDevices);
jest.mock('../src/domains/pharmacy/push/push.validation', () => ({
  validateRegisterPushToken: (req, res, next) => next(),
  validatePushTokenParam: (req, res, next) => next(),
}));
jest.mock('../src/utils/validation', () => ({
  ...jest.requireActual('../src/utils/validation'),
  validateUpdateOrder: () => ({}),
  validateBulkUpdateOrders: () => ({}),
  validateUpdateMedication: () => ({}),
  validateDeleteMedication: () => ({}),
}));
jest.mock('../src/utils/supabaseClient', () => ({}));
jest.mock('@supabase/supabase-js', () => ({ createClient: () => ({}) }));
jest.mock('../src/routes/pharmacy-activity', () => require('express').Router());

jest.mock('../src/domains/auth/pharmacy/pharmacy-auth.service', () => mockAuthSvc);
jest.mock('../src/domains/auth/pharmacy/actor-payload', () => ({ buildActorPayload: () => ({}) }));
jest.mock('../src/domains/auth/pharmacy/stepup.service', () => ({}));
jest.mock('../src/domains/auth/pharmacy/pharmacy-session.service', () => ({
  deviceInfoFromRequest: () => ({}), deviceIdFromRequest: () => 'd', ipFromRequest: () => '127.0.0.1',
}));
jest.mock('../src/domains/auth/admin/admin-auth.service', () => ({}));

const express = require('express');
const request = require('supertest');

const app = express();
app.use(express.json());
app.use('/api/pharmacy', require('../src/routes/pharmacy'));
app.use('/api/auth', require('../src/routes/auth'));
app.use('/api', require('../src/routes/devices'));

const A = 100;
const B_ID = 999;
const notFound = () => Object.assign(new Error('Not found'), { status: 404, code: 'NOT_FOUND' });

// [name, method, url, body, serviceMock, scopedCheck(callArgs)]
const CASES = [
  ['POST /banking/cancel-change', 'post', '/api/pharmacy/banking/cancel-change', { changeId: B_ID },
    mockBanking.cancelBankChange, (a) => a[0] === A && a[1].pharmacyId === A && a[2] === B_ID],
  ['GET /sales/lookup?receipt=', 'get', '/api/pharmacy/sales/lookup?receipt=123', null,
    mockSales.lookupSale, (a) => a[0].pharmacyId === A && a[0].receiptNo === 123],
  ['POST /auth/manager/transfer', 'post', '/api/auth/manager/transfer', { fromUserId: 1, toUserId: B_ID },
    mockAuthSvc.transferManager, (a) => a[0] === 1 && a[1] === B_ID && a[2] === 1 && a[3] === A],
  ['DELETE /auth/devices/:id', 'delete', `/api/auth/devices/${B_ID}`, null,
    mockDevices.revokeOwnDevice, (a) => a[0].userId === 1 && a[0].deviceRowId === B_ID],
  ['POST /pharmacy/team/devices/:id/approve', 'post', `/api/pharmacy/team/devices/${B_ID}/approve`, {},
    mockDevices.approveDevice, (a) => a[0].pharmacyId === A && a[0].approverUserId === 1 && a[0].deviceRowId === B_ID],
  ['POST /pharmacy/team/devices/:id/deny', 'post', `/api/pharmacy/team/devices/${B_ID}/deny`, {},
    mockDevices.denyDevice, (a) => a[0].pharmacyId === A && a[0].denierUserId === 1 && a[0].deviceRowId === B_ID],
];

beforeEach(() => {
  jest.clearAllMocks();
  jest.spyOn(console, 'error').mockImplementation(() => {});
  for (const c of CASES) c[4].mockRejectedValue(notFound());
});

describe('V13 extra routes: foreign id maps to exactly 404 and tenant comes from req.user', () => {
  test.each(CASES)('%s', async (name, method, url, body, svc, scoped) => {
    const req = request(app)[method](url);
    const res = await (body ? req.send(body) : req);

    if (res.status !== 404) {
      throw new Error(`FINDING ${name}: expected 404, got ${res.status} body=${JSON.stringify(res.body)}`
        + ` (service called ${svc.mock.calls.length}x)`);
    }
    expect(svc).toHaveBeenCalledTimes(1);
    expect(scoped(svc.mock.calls[0])).toBe(true);
  });

  test('PATCH /orders/bulk: tenant is req.user.pharmacyId and a body pharmacyId is ignored', async () => {
    mockOrders.bulkUpdateOrderStatus.mockResolvedValue({
      successful: [], failed: [{ orderId: B_ID, reason: 'Order not found for pharmacy' }],
    });
    const res = await request(app).patch('/api/pharmacy/orders/bulk')
      .send({ orderIds: [B_ID], status: 'CONFIRMED', pharmacyId: B_ID });
    expect(res.status).toBe(200);
    expect(mockOrders.bulkUpdateOrderStatus).toHaveBeenCalledTimes(1);
    const a = mockOrders.bulkUpdateOrderStatus.mock.calls[0];
    expect(a[0]).toEqual([B_ID]);
    expect(a[2]).toBe(A);
  });
});