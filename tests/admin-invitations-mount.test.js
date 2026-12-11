// A-03c: router-direct tests cannot catch a missing mount in src/app.js (the A-02b lesson).
// This goes through createApp() and asserts the invitation routes are reachable, are not
// swallowed by the /api/admin router, and that the old password-creating path is gone.

process.env.JWT_SECRET = 'test-secret-0123456789abcdef0123456789abcdef-OK';
process.env.ADMIN_TOKEN_PEPPER = 'test-token-pepper-0123456789abcdef-0123456789';

jest.mock('../src/core/database/prisma', () => ({
  $transaction: (fn) => fn({}),
  $queryRaw: jest.fn().mockResolvedValue([]),
  adminUser: { findUnique: jest.fn().mockResolvedValue(null), update: jest.fn() },
  adminInvitation: { findUnique: jest.fn().mockResolvedValue(null) },
  adminRefreshToken: { findUnique: jest.fn().mockResolvedValue(null), updateMany: jest.fn(), create: jest.fn() },
  pharmacyUser: { findUnique: jest.fn() },
  pushToken: { findMany: jest.fn().mockResolvedValue([]) },
  auditEvent: { create: jest.fn().mockResolvedValue({}) },
}));
jest.mock('../src/utils/audit-logger', () => ({ createAuditLog: jest.fn().mockResolvedValue(undefined) }));

const request = require('supertest');
const { createApp } = require('../src/app');

describe('admin invitation routes are mounted (A-03c)', () => {
  const app = createApp();
  const token = 'T'.repeat(43);

  test.each([
    ['/api/admin/invitations/inspect', { token }],
    ['/api/admin/invitations/password', { token, password: 'Xk9#mQ2vLp8wZr4T' }],
    ['/api/admin/invitations/mfa/begin', { token }],
    ['/api/admin/invitations/complete', { token, code: '123456' }],
  ])('POST %s is reachable without a login and answers the generic invalid-link error', async (url, body) => {
    const res = await request(app).post(url).send(body);
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('INVITATION_INVALID');
    expect(res.headers['cache-control']).toBe('no-store');
  });

  test('a malformed body is a validation error, not a 404 or 401', async () => {
    expect((await request(app).post('/api/admin/invitations/inspect').send({})).status).toBe(400);
  });

  test('the old password-creating admin registration is still 404', async () => {
    expect((await request(app).post('/api/auth/admin/register').send({ email: 'a@x.ng', password: 'whatever-1234' })).status).toBe(404);
  });
});
