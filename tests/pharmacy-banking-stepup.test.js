/**
 * P-08: banking write routes enforce step-up (SEC_STEPUP_ENFORCE=enforce).
 *
 * requireStepUp reads process.env.SEC_STEPUP_ENFORCE per request (mode()),
 * so setting the env in beforeAll is sufficient; the real middleware is used
 * (NOT mocked) so this suite proves the wiring, not a stub.
 *
 * A request with no X-Step-Up header is denied 403 STEP_UP_REQUIRED before
 * the handler runs (require-stepup.js line 108 path), which is the contract
 * Doc 2 §6.1 / P-08 requires for money-destination changes.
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

const express = require('express');
const request = require('supertest');
const router = require('../src/routes/pharmacy');

function makeApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/pharmacy', router);
  return app;
}

describe('P-08 step-up: SEC_STEPUP_ENFORCE=enforce blocks without header', () => {
  const OLD_ENV = { ...process.env };

  beforeAll(() => {
    process.env.SEC_STEPUP_ENFORCE = 'enforce';
  });

  afterAll(() => {
    process.env = OLD_ENV;
  });

  test('POST /banking/setup without X-Step-Up returns 403 STEP_UP_REQUIRED', async () => {
    const app = makeApp();
    const res = await request(app)
      .post('/api/pharmacy/banking/setup')
      .send({ accountNumber: '1234567890', bankCode: '011', bankName: 'First Bank' });

    expect(res.status).toBe(403);
    expect(res.body.error).toBe('STEP_UP_REQUIRED');
  });
});