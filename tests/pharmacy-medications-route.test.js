process.env.JWT_SECRET = 'test-secret-0123456789abcdef0123456789abcdef-OK';

jest.mock('../src/core/authz/can', () => ({
  can: (actor, capability) => (actor.capabilities || []).includes(capability),
}));

const mockSvc = {
  updateOrCreateMedication: jest.fn(),
  archiveMedication: jest.fn(),
  receiveStock: jest.fn(),
  adjustStock: jest.fn(),
  approveAdjustment: jest.fn(),
  fetchMedicationCatalog: jest.fn().mockResolvedValue({ medications: [], pagination: {}, summary: {} }),
};
jest.mock('../src/domains/pharmacy/medications/pharmacy-medications.service', () => mockSvc);

jest.mock('../src/middleware/auth', () => ({
  authenticatePharmacy: (req, _res, next) => {
    const role = req.headers['x-test-role'] || 'MANAGER';
    req.user = { userId: 40, pharmacyId: 7, role, capabilities: JSON.parse(req.headers['x-test-caps'] || '[]') };
    next();
  },
  authorizeRoles: (...roles) => (req, res, next) => {
    if (!roles.includes(req.user.role)) {
      return res.status(403).json({ code: 'FORBIDDEN_CAPABILITY' });
    }
    next();
  },
}));
jest.mock('../src/core/authz/require-capability', () => ({
  requireCapability: () => (req, _res, next) => next(),
  requireAnyCapability: () => (req, _res, next) => next(),
  modeFor: () => 'enforce',
}));
jest.mock('../src/core/authz/require-stepup', () => ({ requireStepUp: () => (_req, _res, next) => next() }));
jest.mock('../src/core/database/prisma', () => ({ $transaction: (fn) => fn({}) }));

const express = require('express');
const request = require('supertest');
const router = require('../src/routes/pharmacy');

const app = express();
app.use(express.json());
app.use((req, _res, next) => { req.requestId = 't'; next(); });
app.use('/api/pharmacy', router);

beforeEach(() => jest.clearAllMocks());

describe('PATCH /medications/:id per-field dispatch (P-10)', () => {
  test('stock-only, with inventory.receive: passes to service', async () => {
    mockSvc.updateOrCreateMedication.mockResolvedValue({ stock: 10 });
    const r = await request(app)
      .patch('/api/pharmacy/medications/100')
      .set('x-test-caps', JSON.stringify(['inventory.receive', 'inventory.view']))
      .send({ stock: 10 });
    expect(r.status).toBe(200);
    expect(mockSvc.updateOrCreateMedication).toHaveBeenCalled();
  });

  test('price field without inventory.price.edit: 403', async () => {
    const r = await request(app)
      .patch('/api/pharmacy/medications/100')
      .set('x-test-caps', JSON.stringify(['inventory.receive', 'inventory.view']))
      .send({ price: 150 });
    expect(r.status).toBe(403);
    expect(r.body.code).toBe('FORBIDDEN_CAPABILITY');
  });

  test('price with inventory.price.edit: passes', async () => {
    mockSvc.updateOrCreateMedication.mockResolvedValue({ price: 150 });
    const r = await request(app)
      .patch('/api/pharmacy/medications/100')
      .set('x-test-caps', JSON.stringify(['inventory.price.edit', 'inventory.view']))
      .send({ price: 150 });
    expect(r.status).toBe(200);
  });
});

describe('DELETE /medications/:id archives (P-10)', () => {
  test('MANAGER: archiveMedication called', async () => {
    mockSvc.archiveMedication.mockResolvedValue({ archived: true });
    const r = await request(app).delete('/api/pharmacy/medications/100').set('x-test-role', 'MANAGER');
    expect(r.status).toBe(200);
    expect(mockSvc.archiveMedication).toHaveBeenCalled();
  });

  test('STAFF: authorizeRoles rejects before handler', async () => {
    const r = await request(app).delete('/api/pharmacy/medications/100').set('x-test-role', 'STAFF');
    expect(r.status).toBe(403);
    expect(mockSvc.archiveMedication).not.toHaveBeenCalled();
  });
});

describe('POST /medications/:id/adjust (P-10)', () => {
  test('approval flow: APPROVAL_REQUIRED reaches client', async () => {
    const err = new Error('Approval required');
    err.code = 'APPROVAL_REQUIRED'; err.status = 409;
    err.details = { adjustmentId: 99 };
    mockSvc.adjustStock.mockRejectedValue(err);
    const r = await request(app).post('/api/pharmacy/medications/100/adjust')
      .set('x-test-caps', JSON.stringify(['inventory.adjust']))
      .send({ delta: -150, reasonCode: 'THEFT' });
    expect(r.status).toBe(409);
    expect(r.body.code).toBe('APPROVAL_REQUIRED');
  });
});

describe('POST /medications/:id/approve-adjustment (P-10)', () => {
  test('calls approveAdjustment and returns the new stock', async () => {
    mockSvc.approveAdjustment.mockResolvedValue({ adjustment: { id: 99, status: 'APPLIED' }, stockAfter: 50 });
    const r = await request(app).post('/api/pharmacy/medications/100/approve-adjustment')
      .send({ adjustmentId: 99 });
    expect(r.status).toBe(200);
    expect(mockSvc.approveAdjustment).toHaveBeenCalledWith(expect.objectContaining({ adjustmentId: 99 }));
  });
});