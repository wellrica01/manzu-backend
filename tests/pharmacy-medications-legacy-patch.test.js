// tests/pharmacy-medications-legacy-patch.test.js
// P-10 backward compat: the PATCH route with { stock: N } must convert to a
// delta and write a StockAdjustment, even though the caller's mental model is
// "set stock to N".
process.env.JWT_SECRET = 'test-secret-0123456789abcdef0123456789abcdef-OK';

const mockSvc = {
  updateOrCreateMedication: jest.fn(),
  archiveMedication: jest.fn(), receiveStock: jest.fn(), adjustStock: jest.fn(),
  approveAdjustment: jest.fn(), fetchMedicationCatalog: jest.fn(),
};
jest.mock('../src/domains/pharmacy/medications/pharmacy-medications.service', () => mockSvc);
jest.mock('../src/middleware/auth', () => ({
  authenticatePharmacy: (req, _res, next) => {
    req.user = { userId: 40, pharmacyId: 7, role: 'MANAGER',
                 capabilities: ['inventory.receive', 'inventory.adjust', 'inventory.price.edit', 'inventory.view'] };
    next();
  },
  authorizeRoles: () => (_req, _res, next) => next(),
}));
jest.mock('../src/core/authz/require-capability', () => ({
  requireCapability: () => (_req, _res, next) => next(),
  requireAnyCapability: () => (_req, _res, next) => next(),
  modeFor: () => 'enforce',
}));
jest.mock('../src/core/authz/require-stepup', () => ({ requireStepUp: () => (_req, _res, next) => next() }));
jest.mock('../src/core/database/prisma', () => ({ $transaction: (fn) => fn({}) }));

const request = require('supertest');
const express = require('express');
const router = require('../src/routes/pharmacy');
const app = (() => {
  const a = express();
  a.use(express.json());
  a.use((req, _res, next) => { req.requestId = 't'; next(); });
  a.use('/api/pharmacy', router);
  return a;
})();

beforeEach(() => jest.clearAllMocks());

test('legacy PATCH with absolute stock calls updateOrCreateMedication with actor', async () => {
  mockSvc.updateOrCreateMedication.mockResolvedValue({
    stock: 5, stockChange: { delta: 2, before: 3, after: 5 },
  });
  const r = await request(app)
    .patch('/api/pharmacy/medications/100')
    .send({ stock: 5 });
  expect(r.status).toBe(200);
  const call = mockSvc.updateOrCreateMedication.mock.calls[0][0];
  // The service receives the absolute stock AND the actor. The delta conversion
  // happens inside the service (tested separately in
  // tests/pharmacy-medications-*.test.js). This test proves the ROUTE forwards
  // both, so the service can do its job.
  expect(call.stock).toBe(5);
  expect(call.actor).toEqual(expect.objectContaining({ id: 40, role: 'MANAGER' }));
});