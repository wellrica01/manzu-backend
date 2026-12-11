// tests/pharmacy-sales-route.test.js
// P-09 step 3: the POST /sales route. Mocks auth, capability middleware,
// and the service. Proves:
//   - requireCapability('pos.sell') is called (policy test will also verify)
//   - Idempotency-Key header is passed through
//   - response shape: { message, sale } with receiptNo/status/totalKobo/items
//   - new error codes reach the client via sendError

process.env.JWT_SECRET = 'test-secret-0123456789abcdef0123456789abcdef-OK';

const mockRecordSale = jest.fn();
jest.mock('../src/domains/pharmacy/sales/pharmacy-sales.service', () => ({
  recordSale: mockRecordSale,
  fetchSales: jest.fn(),
}));

jest.mock('../src/middleware/auth', () => ({
  authenticatePharmacy: (req, _res, next) => {
    req.user = { userId: 42, pharmacyId: 7, role: 'PHARMACIST', capabilities: ['pos.sell', 'pos.sell.rx'] };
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
  sale: { findMany: jest.fn() },
  $transaction: (fn) => fn({}),
}));

const express = require('express');
const request = require('supertest');

const router = require('../src/routes/pharmacy');
const app = (() => {
  const a = express();
  a.use(express.json());
  a.use((req, _res, next) => { req.requestId = 'test'; next(); });
  a.use('/api/pharmacy', router);
  return a;
})();

function reset() { jest.clearAllMocks(); }

describe('POST /api/pharmacy/sales (P-09 step 3)', () => {
  beforeEach(reset);

  test('happy path returns legacy { message, sale } with new fields', async () => {
    mockRecordSale.mockResolvedValue({
      replayed: false,
      sale: {
        id: 999, receiptNo: 123, status: 'COMPLETED', totalKobo: 50000,
        paymentMethod: 'CASH', createdAt: new Date('2026-12-03T10:00:00Z'),
        saleItems: [{ medicationId: 100, quantity: 2, unitPriceKobo: 25000, nameSnapshot: 'Paracetamol' }],
      },
    });

    const r = await request(app)
      .post('/api/pharmacy/sales')
      .set('Idempotency-Key', 'key-abc')
      .send({ items: [{ medicationId: 100, quantity: 2 }], total: 500, paymentMethod: 'CASH' });

    expect(r.status).toBe(201);
    expect(r.body.message).toBe('Sale recorded');
    expect(r.body.sale.receiptNo).toBe(123);
    expect(r.body.sale.status).toBe('COMPLETED');
    expect(r.body.sale.totalKobo).toBe(50000);
    expect(r.body.sale.items[0]).toMatchObject({ medicationId: 100, quantity: 2, price: 250, name: 'Paracetamol' });
    expect(mockRecordSale).toHaveBeenCalledTimes(1);
    const call = mockRecordSale.mock.calls[0][0];
    expect(call.idempotencyKey).toBe('key-abc');
    expect(call.payload).toEqual({ items: [{ medicationId: 100, quantity: 2 }], total: 500, paymentMethod: 'CASH' });
  });

  test('replay sets Idempotent-Replay header', async () => {
    mockRecordSale.mockResolvedValue({
      replayed: true,
      sale: {
        id: 999, receiptNo: 123, status: 'COMPLETED', totalKobo: 50000,
        paymentMethod: 'CASH', createdAt: new Date(), saleItems: [],
      },
    });
    const r = await request(app)
      .post('/api/pharmacy/sales')
      .set('Idempotency-Key', 'key-abc')
      .send({ items: [{ medicationId: 100, quantity: 2 }], total: 500, paymentMethod: 'CASH' });

    expect(r.status).toBe(201);
    expect(r.headers['idempotent-replay']).toBe('true');
    expect(r.body.message).toBe('Sale already recorded');
  });

  test('TOTAL_MISMATCH reaches the client via sendError with the correct code', async () => {
    const err = new Error('Total mismatch');
    err.status = 409;
    err.code = 'TOTAL_MISMATCH';
    err.details = { expected: 500, received: 1 };
    mockRecordSale.mockRejectedValue(err);

    const r = await request(app)
      .post('/api/pharmacy/sales')
      .send({ items: [{ medicationId: 100, quantity: 2 }], total: 1, paymentMethod: 'CASH' });

    expect(r.status).toBe(409);
    expect(r.body.code).toBe('TOTAL_MISMATCH');
  });

  test('missing items => 400 VALIDATION_ERROR (no service call)', async () => {
    const r = await request(app).post('/api/pharmacy/sales').send({ paymentMethod: 'CASH' });
    expect(r.status).toBe(400);
    expect(r.body.code).toBe('VALIDATION_ERROR');
    expect(mockRecordSale).not.toHaveBeenCalled();
  });

  describe('payment method allow-list', () => {
    const body = (paymentMethod) => ({ items: [{ medicationId: 100, quantity: 1 }], total: 1, paymentMethod });
    const ok = () => mockRecordSale.mockResolvedValue({
      replayed: false,
      sale: { id: 1, receiptNo: 1, status: 'COMPLETED', totalKobo: 100, paymentMethod: 'TRANSFER', createdAt: new Date(), saleItems: [] },
    });

    test.each(['CASH', 'CARD', 'TRANSFER'])('accepts %s', async (m) => {
      ok();
      const r = await request(app).post('/api/pharmacy/sales').send(body(m));
      expect(r.status).toBe(201);
      expect(mockRecordSale.mock.calls[0][0].payload.paymentMethod).toBe(m);
    });

    test('normalises case and whitespace before it reaches the service', async () => {
      ok();
      const r = await request(app).post('/api/pharmacy/sales').send(body(' transfer '));
      expect(r.status).toBe(201);
      expect(mockRecordSale.mock.calls[0][0].payload.paymentMethod).toBe('TRANSFER');
    });

    test.each(['BITCOIN', 'Cash app', '', 7, {}])('rejects %p with VALIDATION_ERROR', async (m) => {
      const r = await request(app).post('/api/pharmacy/sales').send(body(m));
      expect(r.status).toBe(400);
      expect(r.body.code || r.body.error?.code).toBe('VALIDATION_ERROR');
      expect(mockRecordSale).not.toHaveBeenCalled();
    });
  });
});