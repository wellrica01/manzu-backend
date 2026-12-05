const express = require('express');
const request = require('supertest');

jest.mock('../src/middleware/auth', () => ({
  authenticate: (req, res, next) => {
    try {
      req.user = JSON.parse(req.headers['x-test-user']);
    } catch (e) {
      return res.status(401).json({ error: 'NO_USER' });
    }
    next();
  },
  authorizeRoles: () => (req, res, next) => next(),
}));

jest.mock('../src/core/database/prisma', () => {
  const state = { orderLookups: 0 };
  return {
    __state: state,
    order: {
      findUnique: async () => {
        state.orderLookups += 1;
        return { userId: 7 };
      },
    },
  };
});

jest.mock('../src/services/refundService', () => ({
  getRefundStatus: async () => ({
    id: 1, orderId: 1, amount: 100, reason: 'test', refundType: 'FULL',
    status: 'COMPLETED', paystackRefundId: null, processedAt: null,
    createdAt: new Date(0), order: {},
  }),
  getOrderRefunds: async () => ([
    { id: 1, amount: 100, reason: 'test', refundType: 'FULL', status: 'COMPLETED', processedAt: null, createdAt: new Date(0) },
  ]),
}));

jest.mock('../src/utils/error-reporter', () => ({
  reportError: () => {},
  ErrorCategory: {},
}));

const prisma = require('../src/core/database/prisma');
const refundsRoutes = require('../src/routes/refunds');

const app = express();
app.use(express.json());
app.use('/api/refunds', refundsRoutes);

const PHARMACY_ADMIN = { userId: 9, id: 9, pharmacyId: 3, role: 'ADMIN' };
const PHARMACY_MANAGER = { userId: 9, id: 9, pharmacyId: 3, role: 'MANAGER' };
const REAL_ADMIN = { adminId: 1, id: 1, role: 'ADMIN' };
const REAL_SUPER = { adminId: 2, id: 2, role: 'SUPER_ADMIN' };
const MIXED = { adminId: 1, userId: 9, id: 1, pharmacyId: 3, role: 'ADMIN' };

function get(path, user) {
  return request(app).get(path).set('x-test-user', JSON.stringify(user));
}

describe('SEC-34: refund reads decide admin by token type, not role string', () => {
  beforeEach(() => {
    prisma.__state.orderLookups = 0;
  });

  test('pharmacy token with role ADMIN is not an admin on GET /:id', async () => {
    const res = await get('/api/refunds/1', PHARMACY_ADMIN);
    expect(res.status).toBe(403);
    expect(prisma.__state.orderLookups).toBe(1);
  });

  test('pharmacy token with role ADMIN is not an admin on the order refunds list', async () => {
    const res = await get('/api/refunds/orders/1/refunds', PHARMACY_ADMIN);
    expect(res.status).toBe(403);
    expect(prisma.__state.orderLookups).toBe(1);
  });

  test('real admin token still reads a refund without an ownership lookup', async () => {
    const res = await get('/api/refunds/1', REAL_ADMIN);
    expect(res.status).toBe(200);
    expect(res.body.refund.id).toBe(1);
    expect(prisma.__state.orderLookups).toBe(0);
  });

  test('real super admin token still reads the order refunds list', async () => {
    const res = await get('/api/refunds/orders/1/refunds', REAL_SUPER);
    expect(res.status).toBe(200);
    expect(res.body.refunds.length).toBe(1);
    expect(prisma.__state.orderLookups).toBe(0);
  });

  test('a token carrying both adminId and pharmacyId is not an admin', async () => {
    const res = await get('/api/refunds/1', MIXED);
    expect(res.status).toBe(403);
    expect(prisma.__state.orderLookups).toBe(1);
  });

  test('pharmacy manager keeps going through the ownership check', async () => {
    const res = await get('/api/refunds/1', PHARMACY_MANAGER);
    expect(res.status).toBe(403);
    expect(prisma.__state.orderLookups).toBe(1);
  });
});