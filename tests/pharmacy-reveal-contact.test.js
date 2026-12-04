'use strict';
process.env.NODE_ENV = 'test';
process.env.SEC_ENFORCE = 'enforce';
delete process.env.SEC_ENFORCE_GROUPS;

const mockOrders = { fetchOrderById: jest.fn() };
const mockAudit = jest.fn();

jest.mock('../src/core/database/prisma', () => ({}));
jest.mock('../src/middleware/auth', () => {
  const authenticatePharmacy = (req, res, next) => {
    const role = req.get('x-test-role');
    if (!role) return res.status(401).json({ error: 'NO_TOKEN' });
    req.user = { userId: 1, pharmacyId: 100, role };
    return next();
  };
  return { authenticatePharmacy, authorizeRoles: () => (req, res, next) => next() };
});
jest.mock('../src/core/throttle', () => ({ hit: async () => ({ count: 1 }) }));
jest.mock('../src/core/detection/evaluator', () => ({ evaluateInline: async () => [] }));
jest.mock('../src/domains/pharmacy/detection/alert.service', () => ({ deliver: async () => {} }));
jest.mock('../src/core/audit/security-event', () => ({ record: async () => {} }));
jest.mock('../src/utils/audit-logger', () => ({ createAuditLog: (...a) => mockAudit(...a) }));
jest.mock('../src/core/authz/require-stepup', () => ({ requireStepUp: () => (req, res, next) => next() }));
jest.mock('../src/core/authz/check-capability', () => ({ checkCapability: () => true }));
jest.mock('../src/middleware/rate-limiting', () => ({
  authLimiter: (req, res, next) => next(), registerLimiter: (req, res, next) => next(),
}));
jest.mock('../src/domains/pharmacy/orders/pharmacy-orders.service', () => mockOrders);
jest.mock('../src/domains/pharmacy/medications/pharmacy-medications.service', () => ({}));
jest.mock('../src/domains/pharmacy/sales/pharmacy-sales.service', () => ({}));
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
jest.mock('../src/utils/supabaseClient', () => ({}));
jest.mock('@supabase/supabase-js', () => ({ createClient: () => ({}) }));
jest.mock('../src/routes/pharmacy-activity', () => require('express').Router());

const express = require('express');
const request = require('supertest');
const auth = require('../src/middleware/auth');
const router = require('../src/routes/pharmacy');

const app = express();
app.use(express.json());
app.use('/api/pharmacy', router);

const reveal = (role) => {
  const r = request(app).post('/api/pharmacy/orders/7/reveal-contact');
  return role ? r.set('x-test-role', role) : r;
};
const ORDER = { id: 7, phone: '08031234567', email: 'a@b.com', address: '1 Zoo Road, Kano' };

beforeEach(() => {
  jest.spyOn(console, 'error').mockImplementation(() => {});
  mockOrders.fetchOrderById.mockReset().mockResolvedValue(ORDER);
  mockAudit.mockReset().mockResolvedValue(undefined);
});

describe('reveal-contact (V13g)', () => {
  test('no token is 401 and nothing is read', async () => {
    const res = await reveal(null);
    expect(res.status).toBe(401);
    expect(mockOrders.fetchOrderById).not.toHaveBeenCalled();
  });

  test.each(['STAFF', 'TECHNICIAN'])('%s is 403 and nothing is read', async (role) => {
    const res = await reveal(role);
    expect(res.status).toBe(403);
    expect(mockOrders.fetchOrderById).not.toHaveBeenCalled();
    expect(mockAudit).not.toHaveBeenCalled();
  });

  test('another pharmacy order is 404 and not audited', async () => {
    mockOrders.fetchOrderById.mockRejectedValue(Object.assign(new Error('Not found'), { status: 404 }));
    const res = await reveal('PHARMACIST');
    expect(res.status).toBe(404);
    expect(mockOrders.fetchOrderById).toHaveBeenCalledWith(100, 7, ['orders.contact.reveal']);
    expect(mockAudit).not.toHaveBeenCalled();
  });

  test.each(['PHARMACIST', 'MANAGER'])('%s gets full contact and it is audited', async (role) => {
    const res = await reveal(role);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ orderId: 7, phone: ORDER.phone, email: ORDER.email, address: ORDER.address });
    expect(mockAudit).toHaveBeenCalledTimes(1);
  });
});

describe('every pharmacy route authenticates', () => {
  test('no route is missing authenticatePharmacy', () => {
    const PUBLIC = ['post /change-password']; // 410 tombstone, Doc 2 section 4.1
    const missing = router.stack
      .filter((l) => l.route && !l.route.stack.some((s) => s.handle === auth.authenticatePharmacy))
      .map((l) => `${Object.keys(l.route.methods)[0]} ${l.route.path}`)
      .filter((r) => !PUBLIC.includes(r));
    expect(missing).toEqual([]);
  });
});