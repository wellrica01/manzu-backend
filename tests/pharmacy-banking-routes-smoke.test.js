/**
 * P-08: banking routes are mounted (router-direct smoke).
 *
 * A router-direct test that mounts `src/routes/pharmacy` and calls the banking
 * routes. If a future refactor unmounts the block (bad merge, route-prefix
 * change), this test returns 404 and fails loudly, which route-policy.test.js
 * cannot do (it reads source text, not the live router).
 *
 * The full createApp() path is deliberately not used: it loads prescription,
 * cart, and checkout routers, which pull in ESM-only packages (file-type,
 * parse5 via isomorphic-dompurify) that Jest 29 cannot resolve. See
 * route-module-load.test.js for createApp()-equivalence coverage.
 *
 * Auth/capability/step-up are mocked as plain object literals (no
 * jest.requireActual) so the handlers are reached and body validation runs.
 * This is the same shape used by devices-routes, pharmacy-activity-route,
 * pharmacy-medications-* and pharmacy-sales-* and is the template for the
 * cross-pharmacy isolation test (V13).
 *
 * Step-up ENFORCEMENT is covered separately in
 * tests/pharmacy-banking-stepup.test.js, which uses the real requireStepUp.
 */

jest.mock('expo-server-sdk', () => ({
  Expo: class Expo { sendPushNotificationsAsync() { return Promise.resolve({}); } },
}));

jest.mock('../src/middleware/auth', () => ({
  authenticatePharmacy: (req, _res, next) => {
    req.user = { userId: 1, pharmacyId: 7, role: 'MANAGER', sid: 'sess-1' };
    next();
  },
  authorizeRoles: () => (_req, _res, next) => next(),
}));

jest.mock('../src/core/authz/require-capability', () => ({
  requireCapability: () => (_req, _res, next) => next(),
  requireAnyCapability: () => (_req, _res, next) => next(),
  modeFor: () => 'enforce',
}));

jest.mock('../src/core/authz/require-stepup', () => ({
  requireStepUp: () => (_req, _res, next) => next(),
}));

const express = require('express');
const request = require('supertest');
const router = require('../src/routes/pharmacy');

function makeApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/pharmacy', router);
  return app;
}

describe('P-08 smoke: banking routes are mounted', () => {
  const app = makeApp();

  // If a route were unmounted the response would be 404. Any non-404 means the
  // handler ran, and these handlers 400 on a missing body. That proves
  // registration without depending on the full createApp() chain.

  test('POST /api/pharmacy/banking/setup with empty body returns 400, not 404', async () => {
    const res = await request(app).post('/api/pharmacy/banking/setup').send({});
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('VALIDATION_ERROR');
  });

  test('PUT /api/pharmacy/banking/update with empty body returns 400, not 404', async () => {
    const res = await request(app).put('/api/pharmacy/banking/update').send({});
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('VALIDATION_ERROR');
  });

  test('POST /api/pharmacy/banking/cancel-change with non-integer changeId returns 400, not 404', async () => {
    const res = await request(app).post('/api/pharmacy/banking/cancel-change').send({ changeId: 'x' });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('VALIDATION_ERROR');
  });

  test('GET /api/pharmacy/banking/status is mounted (not 404)', async () => {
    const res = await request(app).get('/api/pharmacy/banking/status');
    expect(res.status).not.toBe(404);
  });

  test('GET /api/pharmacy/banking/banks is mounted (not 404)', async () => {
    const res = await request(app).get('/api/pharmacy/banking/banks');
    expect(res.status).not.toBe(404);
  });
});