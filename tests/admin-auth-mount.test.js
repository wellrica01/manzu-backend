// tests/admin-auth-mount.test.js
// A-02b lesson: router-direct tests (admin-auth-routes.test.js) cannot catch a
// missing mount in src/app.js. This mounts createApp() and asserts the admin
// session routes are reachable (not 404) and that /api/admin/auth is not
// swallowed by the /api/admin router. Models devices-routes-smoke.test.js.

process.env.JWT_SECRET = 'test-secret-0123456789abcdef0123456789abcdef-OK';

jest.mock('../src/core/database/prisma', () => ({
  $transaction: (fn) => fn({}),
  $queryRaw: jest.fn().mockResolvedValue([]),
  adminUser: { findUnique: jest.fn().mockResolvedValue(null), update: jest.fn() },
  adminRefreshToken: { findUnique: jest.fn().mockResolvedValue(null), updateMany: jest.fn(), create: jest.fn() },
  pharmacyUser: { findUnique: jest.fn() },
  pushToken: { findMany: jest.fn().mockResolvedValue([]) },
  auditEvent: { create: jest.fn().mockResolvedValue({}) },
}));

jest.mock('../src/utils/audit-logger', () => ({
  createAuditLog: jest.fn().mockResolvedValue(undefined),
}));

const request = require('supertest');
const { createApp } = require('../src/app');

describe('admin session routes are mounted (A-02b)', () => {
  const app = createApp();

  test.each([
    ['post', '/api/admin/auth/login'],
    ['post', '/api/admin/auth/refresh'],
    ['post', '/api/admin/auth/logout'],
  ])('%s %s is reachable through createApp()', async (method, url) => {
    const r = await request(app)[method](url).set('Content-Type', 'application/json').send({});
    expect(r.status).not.toBe(404);
  });

  test('the legacy /api/auth/admin/login is gone: it bypassed the second factor (A-03d)', async () => {
    const r = await request(app).post('/api/auth/admin/login').send({});
    expect(r.status).toBe(404);
  });

  test.each([
    ['post', '/api/admin/auth/mfa'],
    ['post', '/api/admin/auth/step-up'],
    ['post', '/api/admin/auth/password'],
    ['post', '/api/admin/auth/recovery-codes'],
    ['get', '/api/admin/auth/security'],
  ])('%s %s is mounted (not 404)', async (method, url) => {
    const r = await request(app)[method](url).set('Content-Type', 'application/json').send({});
    expect(r.status).not.toBe(404);
  });
});
