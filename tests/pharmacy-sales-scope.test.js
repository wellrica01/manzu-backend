// tests/pharmacy-sales-scope.test.js
// P-09 step 5: GET /sales filtering by sales.view.all vs sales.view.own.
process.env.JWT_SECRET = 'test-secret-0123456789abcdef0123456789abcdef-OK';

const mockFindMany = jest.fn();
const mockCount = jest.fn();

jest.mock('../src/middleware/auth', () => ({
  authenticatePharmacy: (req, _res, next) => {
    // V13b: only role is populated; capabilities is deliberately absent.
    // The route must resolve sales.view.all from role via can().
    const role = req.headers['x-test-role'] || 'STAFF';
    req.user = { userId: 42, pharmacyId: 7, role };
    next();
  },
  authorizeRoles: () => (_req, _res, next) => next(),
}));
// Keep the route gate mocked (it is a passthrough in this unit).
// Expose a real actorFromRequest so the handler builds a proper actor from role.
jest.mock('../src/core/authz/require-capability', () => {
  const actual = jest.requireActual('../src/core/authz/require-capability');
  return {
    requireCapability: () => (_req, _res, next) => next(),
    requireAnyCapability: () => (_req, _res, next) => next(),
    actorFromRequest: actual.actorFromRequest,
    modeFor: actual.modeFor,
  };
});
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
test('MANAGER resolves sales.view.all from role alone (V13b regression)', async () => {
  // No req.user.capabilities anywhere in this file; role is the only input.
  const r = await request(app).get('/api/pharmacy/sales').set('x-test-role', 'MANAGER');
  expect(r.status).toBe(200);
  const [firstFindCall] = mockFindMany.mock.calls;
  expect(firstFindCall[0].where.cashierId).toBeUndefined();
  expect(r.body.stats.totalRevenue).toBe(0);
});

test('STAFF resolves sales.view.own from role alone (V13b regression)', async () => {
  const r = await request(app).get('/api/pharmacy/sales').set('x-test-role', 'STAFF');
  expect(r.status).toBe(200);
  const [firstFindCall] = mockFindMany.mock.calls;
  expect(firstFindCall[0].where.cashierId).toBe(42);
  expect(r.body.stats.totalRevenue).toBeUndefined();
});
