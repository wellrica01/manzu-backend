'use strict';
process.env.NODE_ENV = 'test';

const mockOrders = { fetchOrderById: jest.fn(), updateOrderStatus: jest.fn() };
const mockMeds = {
  updateOrCreateMedication: jest.fn(), archiveMedication: jest.fn(), receiveStock: jest.fn(),
  adjustStock: jest.fn(), approveAdjustment: jest.fn(),
};
const mockSales = { voidSale: jest.fn(), refundSale: jest.fn() };
const mockAuthSvc = {
  editPharmacyUser: jest.fn(), deletePharmacyUser: jest.fn(), createInvite: jest.fn(),
  suspendPharmacyUser: jest.fn(), reactivatePharmacyUser: jest.fn(), resetPharmacyUserPin: jest.fn(),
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

// pharmacy.js dependencies
jest.mock('../src/domains/pharmacy/orders/pharmacy-orders.service', () => mockOrders);
jest.mock('../src/domains/pharmacy/medications/pharmacy-medications.service', () => mockMeds);
jest.mock('../src/domains/pharmacy/sales/pharmacy-sales.service', () => mockSales);
jest.mock('../src/domains/pharmacy/users/pharmacy-users.service', () => ({}));
jest.mock('../src/domains/pharmacy/profile/pharmacy-profile.service', () => ({}));
jest.mock('../src/domains/pharmacy/analytics/pharmacy-analytics.service', () => ({}));
jest.mock('../src/domains/pharmacy/dashboard/pharmacy-dashboard.service', () => ({}));
jest.mock('../src/domains/pharmacy/banking/pharmacy-banking.service', () => ({}));
jest.mock('../src/domains/pharmacy/payouts/pharmacy-payouts.service', () => ({}));
jest.mock('../src/domains/pharmacy/push/push.service', () => ({}));
jest.mock('../src/domains/pharmacy/settings/settings.service', () => ({}));
jest.mock('../src/domains/pharmacy/push/push.validation', () => ({
  validateRegisterPushToken: (req, res, next) => next(),
  validatePushTokenParam: (req, res, next) => next(),
}));
jest.mock('../src/utils/validation', () => ({
  ...jest.requireActual('../src/utils/validation'),
  validateUpdateOrder: () => ({}),
  validateUpdateMedication: () => ({}),
  validateDeleteMedication: () => ({}),
}));
jest.mock('../src/utils/supabaseClient', () => ({}));
jest.mock('@supabase/supabase-js', () => ({ createClient: () => ({}) }));
jest.mock('../src/routes/pharmacy-activity', () => require('express').Router());

// auth.js dependencies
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

const A = 100;
const B_ID = 999;

// Matches what the real services throw (appError sets both status and code).
const notFound = () => Object.assign(new Error('Not found'), { status: 404, code: 'NOT_FOUND' });
// PATCH /orders keys on error.code === 'ORDER_NOT_FOUND' (route line 556; service line 310).
const orderNotFound = () => Object.assign(new Error('Order not found for pharmacy'), { code: 'ORDER_NOT_FOUND' });

const objScoped = (a) => a[0].pharmacyId === A && (a[0].medicationId === B_ID || a[0].adjustmentId === B_ID);
const authScoped = (idx) => (a) => a[0] === B_ID && a[idx] === A;

// [name, method, url, body, serviceMock, scopedCheck]
const CASES = [
  ['GET /orders/:orderId', 'get', `/api/pharmacy/orders/${B_ID}`, null, mockOrders.fetchOrderById,
    (a) => a[0] === A && Number(a[1]) === B_ID],
  ['PATCH /orders/:orderId', 'patch', `/api/pharmacy/orders/${B_ID}`, { status: 'CONFIRMED' }, mockOrders.updateOrderStatus,
    (a) => a[0] === B_ID && a[2] === A],
  ['PATCH /medications/:id', 'patch', `/api/pharmacy/medications/${B_ID}`, { price: 100 }, mockMeds.updateOrCreateMedication, objScoped],
  ['DELETE /medications/:id', 'delete', `/api/pharmacy/medications/${B_ID}`, null, mockMeds.archiveMedication, objScoped],
  ['POST /medications/:id/receive', 'post', `/api/pharmacy/medications/${B_ID}/receive`, { quantity: 1 }, mockMeds.receiveStock, objScoped],
  ['POST /medications/:id/adjust', 'post', `/api/pharmacy/medications/${B_ID}/adjust`, { delta: -1, reasonCode: 'DAMAGE' }, mockMeds.adjustStock, objScoped],
  ['POST /medications/:id/approve-adjustment', 'post', `/api/pharmacy/medications/1/approve-adjustment`, { adjustmentId: B_ID }, mockMeds.approveAdjustment, objScoped],
  ['POST /sales/:id/void', 'post', `/api/pharmacy/sales/${B_ID}/void`, { reasonCode: 'CUSTOMER_REQUEST', note: 'test' }, mockSales.voidSale,
    (a) => a[0].pharmacyId === A && String(a[0].saleId) === String(B_ID)],
  ['POST /sales/:id/refund', 'post', `/api/pharmacy/sales/${B_ID}/refund`, { lines: [], reasonCode: 'OTHER', note: 'test' }, mockSales.refundSale,
    (a) => a[0].pharmacyId === A && a[0].actor.pharmacyId === A && a[0].saleId === B_ID],
  ['PATCH /auth/users/:userId', 'patch', `/api/auth/users/${B_ID}`, { name: 'Alice Bello', email: 'alice@example.com' }, mockAuthSvc.editPharmacyUser, authScoped(3)],
  ['DELETE /auth/users/:userId', 'delete', `/api/auth/users/${B_ID}`, null, mockAuthSvc.deletePharmacyUser, authScoped(2)],
  ['POST /auth/users/:userId/invite', 'post', `/api/auth/users/${B_ID}/invite`, {}, mockAuthSvc.createInvite, authScoped(2)],
  ['POST /auth/users/:userId/suspend', 'post', `/api/auth/users/${B_ID}/suspend`, {}, mockAuthSvc.suspendPharmacyUser, authScoped(2)],
  ['POST /auth/users/:userId/reactivate', 'post', `/api/auth/users/${B_ID}/reactivate`, {}, mockAuthSvc.reactivatePharmacyUser, authScoped(2)],
  ['POST /auth/users/:userId/pin-reset', 'post', `/api/auth/users/${B_ID}/pin-reset`, {}, mockAuthSvc.resetPharmacyUserPin, authScoped(2)],
];

beforeEach(() => {
  jest.clearAllMocks();
  jest.spyOn(console, 'error').mockImplementation(() => {});
  for (const c of CASES) c[4].mockRejectedValue(notFound());
  mockOrders.updateOrderStatus.mockRejectedValue(orderNotFound());
});

describe('V13 route layer: foreign id maps to exactly 404 and tenant comes from req.user', () => {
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
});