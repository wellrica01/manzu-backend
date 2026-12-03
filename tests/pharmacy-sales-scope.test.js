// tests/pharmacy-sales-scope.test.js
// P-09 step 5: GET /sales filtering by sales.view.all vs sales.view.own.
process.env.JWT_SECRET = 'test-secret-0123456789abcdef0123456789abcdef-OK';

const mockFindMany = jest.fn();
const mockCount = jest.fn();

jest.mock('../src/middleware/auth', () => ({
  authenticatePharmacy: (req, _res, next) => {
    // Role is set by the test via a header, so a single app can test both roles.
    const role = req.headers['x-test-role'] || 'STAFF';
    req.user = {
      userId: 42, pharmacyId: 7, role,
      capabilities: role === 'MANAGER'
        ? ['sales.view.own', 'sales.view.all']
        : ['sales.view.own'],
    };
    next();
  },
  authorizeRoles: () => (_req, _res, next) => next(),
}));
jest.mock('../src/core/authz/require-capability', () => ({
  requireCapability: () => (_req, _res, next) => next(),
  requireAnyCapability: () => (_req, _res, next) => next(),
}));
jest.mock('../src/core/authz/require-stepup', () => ({
  requireStepUp: () => (_req, _res, next) => next(),
}));
jest.mock('../src/core/database/prisma', () => ({
  sale: { findMany: mockFindMany, count: mockCount },
  $transaction: (fn) => fn({}),
}));

const express = require('express');
const request = require('supertest');
const router = require('../src/routes/pharmacy');

const app = express();
app.use(express.json());
app.use((req, _res, next) => { req.requestId = 't'; next(); });
app.use('/api/pharmacy', router);

beforeEach(() => {
  jest.clearAllMocks();
  mockFindMany.mockResolvedValue([]);
  mockCount.mockResolvedValue(0);
});

test('STAFF: where.cashierId = actor, no totalRevenue in stats', async () => {
  const r = await request(app).get('/api/pharmacy/sales').set('x-test-role', 'STAFF');
  expect(r.status).toBe(200);
  const [firstFindCall] = mockFindMany.mock.calls;
  expect(firstFindCall[0].where.cashierId).toBe(42);
  expect(r.body.stats.totalRevenue).toBeUndefined();
});

test('MANAGER: no cashierId filter, totalRevenue present', async () => {
  const r = await request(app).get('/api/pharmacy/sales').set('x-test-role', 'MANAGER');
  expect(r.status).toBe(200);
  const [firstFindCall] = mockFindMany.mock.calls;
  expect(firstFindCall[0].where.cashierId).toBeUndefined();
  expect(r.body.stats.totalRevenue).toBe(0);
});