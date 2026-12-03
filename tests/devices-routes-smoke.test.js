// tests/devices-routes-smoke.test.js
// P-13c-c lesson 2: the router-direct tests in devices-routes.test.js cannot
// catch a wrong mount prefix in src/app.js. This file mounts createApp()
// with REAL middleware and asserts the device routes are reachable under
// /api/pharmacy/team/devices/... — a 401 (no auth) or a 4xx-from-service
// proves the route exists; a route-miss 404 would not.

process.env.JWT_SECRET = 'test-secret-0123456789abcdef0123456789abcdef-OK';

jest.mock('../src/core/database/prisma', () => {
  const mockTx = {
    userDevice: { update: jest.fn(), findUnique: jest.fn() },
    pharmacyUser: { findMany: jest.fn() },
    $queryRaw: jest.fn().mockResolvedValue([]),
  };
  return {
    $transaction: (fn) => fn(mockTx),
    userDevice: { findMany: jest.fn() },
    $queryRaw: jest.fn(),
    pushToken: { findMany: jest.fn().mockResolvedValue([]), deleteMany: jest.fn(), upsert: jest.fn() },
    pharmacyUser: { findUnique: jest.fn() },
    pharmacyRefreshToken: { findUnique: jest.fn(), create: jest.fn(), update: jest.fn(), updateMany: jest.fn() },
    auditEvent: { create: jest.fn().mockResolvedValue({}) },
  };
});

jest.mock('../src/utils/audit-logger', () => ({ createAuditLog: jest.fn().mockResolvedValue(undefined) }));

const request = require('supertest');
const { createApp } = require('../src/app');

describe('device routes reachable via createApp() (P-13c-c lesson 2)', () => {
  test('POST /api/pharmacy/team/devices/1/approve hits the real mount', async () => {
    const app = createApp();
    const r = await request(app)
      .post('/api/pharmacy/team/devices/1/approve')
      .set('Content-Type', 'application/json');
    // No token => 401 from real authenticatePharmacy. The point is: it is NOT
    // a route miss. A wrong mount prefix would produce Express's HTML 404
    // "Cannot POST /api/devices/pharmacy/team/devices/1/approve" or similar.
    expect(r.status).not.toBe(404);
    expect(r.status).toBe(401);
  });

  test('GET /api/auth/devices hits the real mount', async () => {
    const app = createApp();
    const r = await request(app).get('/api/auth/devices');
    expect(r.status).toBe(401);
  });
});