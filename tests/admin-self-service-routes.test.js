process.env.JWT_SECRET_STEPUP = 'test-stepup-secret-0123456789abcdef-0123456789';
process.env.JWT_SECRET = 'test-legacy-secret-0123456789abcdef-0123456789';

const mockSeen = new Set();
jest.mock('../src/core/throttle', () => ({
  hit: jest.fn(async ({ key }) => {
    if (mockSeen.has(key)) return { allowed: false, retryAfterMs: 1000 };
    mockSeen.add(key);
    return { allowed: true, retryAfterMs: 0 };
  }),
}));
jest.mock('../src/middleware/rate-limiting', () => ({ authLimiter: (q, s, n) => n(), sessionLimiter: (q, s, n) => n() }));
jest.mock('../src/middleware/auth', () => ({
  authenticateAdmin: (req, res, next) => {
    if (!req.get('x-test-admin')) return res.status(401).json({ error: 'NO_TOKEN' });
    req.user = { adminId: 7, sid: 'fam-1', role: 'SUPER_ADMIN' };
    return next();
  },
}));
jest.mock('../src/domains/auth/admin/admin-auth.service', () => ({ loginAdmin: jest.fn(), completeMfaLogin: jest.fn() }));
jest.mock('../src/domains/auth/admin/admin-session.service', () => ({ refreshSession: jest.fn(), logout: jest.fn() }));
jest.mock('../src/domains/auth/admin/admin-mfa.service', () => ({ regenerateRecoveryCodes: jest.fn() }));
jest.mock('../src/domains/auth/admin/admin-stepup.service', () => ({ grant: jest.fn() }));
jest.mock('../src/domains/auth/admin/admin-password.service', () => ({ setPassword: jest.fn() }));
jest.mock('../src/domains/auth/admin/admin-security.service', () => ({ getSecurity: jest.fn() }));
jest.mock('../src/utils/adminValidation', () => {
  const z = require('zod');
  return { adminLoginSchema: z.object({ email: z.string().email(), password: z.string().min(1) }) };
});

const request = require('supertest');
const express = require('express');
const authService = require('../src/domains/auth/admin/admin-auth.service');
const mfaService = require('../src/domains/auth/admin/admin-mfa.service');
const stepUpService = require('../src/domains/auth/admin/admin-stepup.service');
const passwordService = require('../src/domains/auth/admin/admin-password.service');
const securityService = require('../src/domains/auth/admin/admin-security.service');
const { signStepUpToken } = require('../src/domains/auth/admin/admin-stepup.core');
const { hashPayload } = require('../src/core/authz/payload-hash');
const router = require('../src/routes/admin-auth');

const app = express();
app.use(express.json());
app.use('/api/admin/auth', router);

const cookieOf = (res) => (res.headers['set-cookie'] || []).find((c) => c.startsWith('manzu_admin_rt='));
const authed = (r) => r.set('x-test-admin', '1');
const tokenFor = (scope, path, body) => signStepUpToken({ adminId: 7, sessionId: 'fam-1', scope, payloadHash: hashPayload({ method: 'POST', path, body }) });
const admin = { id: 7, email: 'owner@manzu.ng', name: 'Owner', role: 'SUPER_ADMIN' };

beforeEach(() => { jest.clearAllMocks(); mockSeen.clear(); });

describe('login and MFA completion', () => {
  test('login for an admin with MFA returns the challenge and sets NO cookie', async () => {
    authService.loginAdmin.mockResolvedValue({ mfaRequired: true, challengeToken: 'chal', expiresIn: 300 });
    const res = await request(app).post('/api/admin/auth/login').send({ email: 'owner@manzu.ng', password: 'pw' });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ mfaRequired: true, challengeToken: 'chal', expiresIn: 300 });
    expect(cookieOf(res)).toBeUndefined();
    expect(res.headers['cache-control']).toBe('no-store');
  });

  test('POST /mfa returns the access token in the body, the refresh token only in the cookie', async () => {
    authService.completeMfaLogin.mockResolvedValue({ token: 'access', refreshToken: 'refresh-secret', admin, recoveryReviewRequired: false });
    const res = await request(app).post('/api/admin/auth/mfa').send({ challengeToken: 'c'.repeat(30), code: '123456' });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ token: 'access', expiresIn: 900, admin: { id: 7, role: 'SUPER_ADMIN' } });
    expect(res.body.recoveryReviewRequired).toBeUndefined();
    expect(JSON.stringify(res.body)).not.toContain('refresh-secret');
    expect(cookieOf(res)).toContain('refresh-secret');
    expect(authService.completeMfaLogin).toHaveBeenCalledWith(expect.objectContaining({ challengeToken: 'c'.repeat(30), code: '123456' }));
  });

  test('a recovery-code sign-in tells the client to review recovery codes', async () => {
    authService.completeMfaLogin.mockResolvedValue({ token: 'a', refreshToken: 'r', admin, recoveryReviewRequired: true });
    const res = await request(app).post('/api/admin/auth/mfa').send({ challengeToken: 'c'.repeat(30), code: 'ABCDE-FGHJK' });
    expect(res.body.recoveryReviewRequired).toBe(true);
  });

  test.each([[401, 'INVALID_MFA_CODE'], [401, 'MFA_CHALLENGE_INVALID'], [403, 'ACCOUNT_LOCKED'], [403, 'MFA_ENROLMENT_REQUIRED']])('maps %i %s without a cookie', async (status, code) => {
    authService.completeMfaLogin.mockRejectedValue(Object.assign(new Error('x'), { status, code }));
    const res = await request(app).post('/api/admin/auth/mfa').send({ challengeToken: 'c'.repeat(30), code: '123456' });
    expect(res.status).toBe(status);
    expect(res.body.error).toBe(code);
    expect(cookieOf(res)).toBeUndefined();
  });

  test('validation: missing fields, extra fields and a short challenge never reach the service', async () => {
    for (const bad of [{}, { challengeToken: 'short', code: '123456' }, { challengeToken: 'c'.repeat(30), code: '123456', extra: 1 }]) {
      expect((await request(app).post('/api/admin/auth/mfa').send(bad)).status).toBe(400);
    }
    expect(authService.completeMfaLogin).not.toHaveBeenCalled();
  });
});

describe('every self-service route needs an admin session', () => {
  test.each([['get', '/security'], ['post', '/step-up'], ['post', '/password'], ['post', '/recovery-codes']])('%s %s without a session is 401 and never reaches a service', async (method, path) => {
    const res = await request(app)[method]('/api/admin/auth' + path).send({});
    expect(res.status).toBe(401);
    expect(securityService.getSecurity).not.toHaveBeenCalled();
    expect(stepUpService.grant).not.toHaveBeenCalled();
    expect(passwordService.setPassword).not.toHaveBeenCalled();
    expect(mfaService.regenerateRecoveryCodes).not.toHaveBeenCalled();
  });
});

describe('GET /security', () => {
  test('returns the caller\'s own facts, never cacheable', async () => {
    securityService.getSecurity.mockResolvedValue({ mfa: { enrolled: true, recoveryCodesRemaining: 9 }, recoveryReviewPending: false });
    const res = await authed(request(app).get('/api/admin/auth/security'));
    expect(res.status).toBe(200);
    expect(securityService.getSecurity).toHaveBeenCalledWith(7);
    expect(res.headers['cache-control']).toBe('no-store');
  });
});

describe('POST /step-up', () => {
  const input = { code: '123456', scope: 'admin.password.change', method: 'POST', path: '/api/admin/auth/password', body: { newPassword: 'x' } };

  test('passes the validated request to the grant with the caller\'s admin id and session', async () => {
    stepUpService.grant.mockResolvedValue({ stepUpToken: 'tok', expiresIn: 300, scope: input.scope, method: 'totp' });
    const res = await authed(request(app).post('/api/admin/auth/step-up')).send(input);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ stepUpToken: 'tok', expiresIn: 300, scope: input.scope });
    expect(stepUpService.grant).toHaveBeenCalledWith(expect.objectContaining({ adminId: 7, sessionId: 'fam-1', code: '123456', scope: input.scope, path: input.path }));
  });

  test('rejects an unknown scope, a GET method, an extra field and a missing code', async () => {
    for (const bad of [{ ...input, scope: 'admin.everything' }, { ...input, method: 'GET' }, { ...input, extra: true }, { ...input, code: undefined }]) {
      expect((await authed(request(app).post('/api/admin/auth/step-up')).send(bad)).status).toBe(400);
    }
    expect(stepUpService.grant).not.toHaveBeenCalled();
  });

  test('a wrong code and a throttle denial reach the client with their codes', async () => {
    stepUpService.grant.mockRejectedValueOnce(Object.assign(new Error('x'), { status: 401, code: 'INVALID_MFA_CODE' }));
    expect((await authed(request(app).post('/api/admin/auth/step-up')).send(input)).body.error).toBe('INVALID_MFA_CODE');
    stepUpService.grant.mockRejectedValueOnce(Object.assign(new Error('x'), { status: 429, code: 'RATE_LIMITED', retryAfterMs: 61000 }));
    const res = await authed(request(app).post('/api/admin/auth/step-up')).send(input);
    expect(res.status).toBe(429);
    expect(res.headers['retry-after']).toBe('61');
  });
});

describe('POST /password (T3)', () => {
  const body = { newPassword: 'Xk9#mQ2vLp8wZr4T' };
  const path = '/api/admin/auth/password';

  test('without a step-up token: 403 STEP_UP_REQUIRED and nothing changes', async () => {
    const res = await authed(request(app).post(path)).send(body);
    expect(res.status).toBe(403);
    expect(res.body.error).toBe('STEP_UP_REQUIRED');
    expect(passwordService.setPassword).not.toHaveBeenCalled();
  });

  test('with a token bound to exactly this request: changes the password, ends all sessions, clears the cookie', async () => {
    passwordService.setPassword.mockResolvedValue({ adminId: 7, tokenVersion: 4, needsRecheck: false });
    const res = await authed(request(app).post(path)).set('X-Step-Up', tokenFor('admin.password.change', path, body)).send(body);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ message: 'Password changed. Please sign in again.', signedOut: true });
    expect(cookieOf(res)).toContain('Max-Age=0');
    expect(passwordService.setPassword).toHaveBeenCalledWith(expect.objectContaining({ adminId: 7, newPassword: body.newPassword, via: 'change', revokeSessions: true }));
  });

  test('a token minted for a DIFFERENT new password is refused', async () => {
    const res = await authed(request(app).post(path)).set('X-Step-Up', tokenFor('admin.password.change', path, { newPassword: 'Another-Strong-Pass-99' })).send(body);
    expect(res.status).toBe(403);
    expect(res.body.error).toBe('STEP_UP_INVALID');
    expect(passwordService.setPassword).not.toHaveBeenCalled();
  });

  test('a refused password explains why (reason and suggestions) but nothing internal', async () => {
    passwordService.setPassword.mockRejectedValue(Object.assign(new Error('too weak'), { status: 400, code: 'PASSWORD_REJECTED', reason: 'TOO_WEAK', suggestions: ['Add a word'] }));
    const res = await authed(request(app).post(path)).set('X-Step-Up', tokenFor('admin.password.change', path, body)).send(body);
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ error: 'PASSWORD_REJECTED', details: { reason: 'TOO_WEAK', suggestions: ['Add a word'] } });
  });
});

describe('POST /recovery-codes (T3)', () => {
  const path = '/api/admin/auth/recovery-codes';

  test('without a step-up token: 403 STEP_UP_REQUIRED', async () => {
    const res = await authed(request(app).post(path)).send({});
    expect(res.status).toBe(403);
    expect(mfaService.regenerateRecoveryCodes).not.toHaveBeenCalled();
  });

  test('a token for the OTHER scope is refused, the right one regenerates and returns the codes once, uncached', async () => {
    const wrong = await authed(request(app).post(path)).set('X-Step-Up', tokenFor('admin.password.change', path, {})).send({});
    expect(wrong.status).toBe(403);
    mfaService.regenerateRecoveryCodes.mockResolvedValue({ recoveryCodes: ['AAAAA-BBBBB'] });
    const res = await authed(request(app).post(path)).set('X-Step-Up', tokenFor('admin.recovery_codes.regenerate', path, {})).send({});
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ recoveryCodes: ['AAAAA-BBBBB'] });
    expect(res.headers['cache-control']).toBe('no-store');
    expect(mfaService.regenerateRecoveryCodes).toHaveBeenCalledWith(expect.objectContaining({ adminId: 7 }));
  });

  test('a body is refused (strict), so an attacker cannot smuggle fields into the bound payload', async () => {
    const res = await authed(request(app).post(path)).set('X-Step-Up', tokenFor('admin.recovery_codes.regenerate', path, { x: 1 })).send({ x: 1 });
    expect(res.status).toBe(400);
  });
});
