const request = require('supertest');
const express = require('express');

jest.mock('../src/middleware/rate-limiting', () => ({
  authLimiter: (req, res, next) => next(),
  sessionLimiter: (req, res, next) => next(),
}), { virtual: true });
jest.mock('../src/domains/auth/admin/admin-auth.service', () => ({ loginAdmin: jest.fn() }), { virtual: true });
jest.mock('../src/domains/auth/admin/admin-session.service', () => ({ refreshSession: jest.fn(), logout: jest.fn() }), { virtual: true });
jest.mock('../src/utils/adminValidation', () => {
  const z = require('zod');
  return { adminLoginSchema: z.object({ email: z.string().email(), password: z.string().min(1) }) };
}, { virtual: true });

const authService = require('../src/domains/auth/admin/admin-auth.service');
const sessionService = require('../src/domains/auth/admin/admin-session.service');
const router = require('../src/routes/admin-auth');

const app = express();
app.use(express.json());
app.use('/api/admin/auth', router);

const cookieOf = (res) => (res.headers['set-cookie'] || []).find((c) => c.startsWith('manzu_admin_rt='));
const admin = { id: 7, email: 'owner@manzu.ng', name: 'Owner', role: 'SUPER_ADMIN' };

beforeEach(() => jest.clearAllMocks());

describe('POST /login', () => {
  test('returns the access token in the body and the refresh token only in an HttpOnly cookie', async () => {
    authService.loginAdmin.mockResolvedValue({ token: 'access.jwt', refreshToken: 'refresh-secret-value', admin });
    const res = await request(app).post('/api/admin/auth/login').set('User-Agent', 'Jest').send({ email: 'owner@manzu.ng', password: 'pw' });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ token: 'access.jwt', expiresIn: 900, admin: { id: 7, role: 'SUPER_ADMIN' } });
    expect(JSON.stringify(res.body)).not.toContain('refresh-secret-value');
    const c = cookieOf(res);
    expect(c).toContain('HttpOnly');
    expect(c).toContain('SameSite=Strict');
    expect(c).toContain('Path=/api/admin/auth');
    expect(authService.loginAdmin).toHaveBeenCalledWith(expect.objectContaining({ meta: expect.objectContaining({ deviceInfo: 'Jest' }) }));
  });

  test('validation failure is 400 and never reaches the service', async () => {
    const res = await request(app).post('/api/admin/auth/login').send({ email: 'nope' });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('VALIDATION_ERROR');
    expect(authService.loginAdmin).not.toHaveBeenCalled();
  });

  test.each([
    [{ status: 401, code: 'INVALID_CREDENTIALS', message: 'Invalid email or password' }, 401, 'INVALID_CREDENTIALS'],
    [{ status: 403, code: 'ACCOUNT_LOCKED', message: 'locked', retryAfterMs: 120000 }, 403, 'ACCOUNT_LOCKED'],
    [{ status: 429, code: 'RATE_LIMITED', message: 'slow down', retryAfterMs: 30000 }, 429, 'RATE_LIMITED'],
  ])('maps %j', async (error, status, code) => {
    authService.loginAdmin.mockRejectedValue(Object.assign(new Error(error.message), error));
    const res = await request(app).post('/api/admin/auth/login').send({ email: 'owner@manzu.ng', password: 'pw' });
    expect(res.status).toBe(status);
    expect(res.body.error).toBe(code);
    if (error.retryAfterMs) expect(res.headers['retry-after']).toBe(String(Math.ceil(error.retryAfterMs / 1000)));
    expect(cookieOf(res)).toBeUndefined();
  });

  test('an unexpected error is a generic 500 with no internal message', async () => {
    authService.loginAdmin.mockRejectedValue(new Error('connection string postgres://secret'));
    const res = await request(app).post('/api/admin/auth/login').send({ email: 'owner@manzu.ng', password: 'pw' });
    expect(res.status).toBe(500);
    expect(JSON.stringify(res.body)).not.toContain('postgres://secret');
  });
});

describe('POST /refresh', () => {
  test('no cookie is SESSION_REVOKED and never reaches the service', async () => {
    const res = await request(app).post('/api/admin/auth/refresh');
    expect(res.status).toBe(401);
    expect(res.body.error).toBe('SESSION_REVOKED');
    expect(sessionService.refreshSession).not.toHaveBeenCalled();
  });

  test('a body refreshToken is ignored: only the cookie counts', async () => {
    const res = await request(app).post('/api/admin/auth/refresh').send({ refreshToken: 'from-body' });
    expect(res.status).toBe(401);
    expect(sessionService.refreshSession).not.toHaveBeenCalled();
  });

  test('rotates: new access token in the body, new refresh token in the cookie', async () => {
    sessionService.refreshSession.mockResolvedValue({ token: 'new.access', refreshToken: 'rotated-refresh' });
    const res = await request(app).post('/api/admin/auth/refresh').set('Cookie', 'manzu_admin_rt=old-refresh');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ token: 'new.access', expiresIn: 900 });
    expect(sessionService.refreshSession.mock.calls[0][0]).toBe('old-refresh');
    expect(cookieOf(res)).toContain('rotated-refresh');
  });

  test('a refused refresh clears the cookie and reports the contract code', async () => {
    sessionService.refreshSession.mockRejectedValue(Object.assign(new Error('Session ended'), { status: 401, code: 'SESSION_REVOKED', reason: 'idle' }));
    const res = await request(app).post('/api/admin/auth/refresh').set('Cookie', 'manzu_admin_rt=old');
    expect(res.status).toBe(401);
    expect(res.body.error).toBe('SESSION_REVOKED');
    expect(JSON.stringify(res.body)).not.toContain('idle');
    expect(cookieOf(res)).toContain('Max-Age=0');
  });
});

describe('POST /logout', () => {
  test('revokes server-side, clears the cookie, always 200', async () => {
    const res = await request(app).post('/api/admin/auth/logout').set('Cookie', 'manzu_admin_rt=tok');
    expect(res.status).toBe(200);
    expect(sessionService.logout).toHaveBeenCalledWith('tok');
    expect(cookieOf(res)).toContain('Max-Age=0');
  });

  test('is idempotent with no cookie and survives a service failure', async () => {
    expect((await request(app).post('/api/admin/auth/logout')).status).toBe(200);
    sessionService.logout.mockRejectedValue(new Error('db down'));
    expect((await request(app).post('/api/admin/auth/logout').set('Cookie', 'manzu_admin_rt=tok')).status).toBe(200);
  });
});