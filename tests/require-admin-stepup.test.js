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

const express = require('express');
const request = require('supertest');
const jwt = require('jsonwebtoken');
const { requireAdminStepUp } = require('../src/core/authz/require-admin-stepup');
const { signStepUpToken } = require('../src/domains/auth/admin/admin-stepup.core');
const { hashPayload } = require('../src/core/authz/payload-hash');

const URL_PATH = '/api/admin/auth/password';
const SCOPE = 'admin.password.change';
const body = { newPassword: 'Xk9#mQ2vLp8wZr4T' };
const user = { adminId: 7, sid: 'fam-1' };

const app = express();
app.use(express.json());
app.use((req, res, next) => { if (req.get('x-user')) req.user = JSON.parse(req.get('x-user')); next(); });
const router = express.Router();
router.post('/password', requireAdminStepUp(SCOPE), (req, res) => res.status(200).json({ ok: true }));
router.post('/other', requireAdminStepUp('admin.recovery_codes.regenerate'), (req, res) => res.status(200).json({ ok: true }));
app.use('/api/admin/auth', router);

const good = (over = {}) => signStepUpToken({ adminId: 7, sessionId: 'fam-1', scope: SCOPE, payloadHash: hashPayload({ method: 'POST', path: URL_PATH, body }), ...over });
const call = (token, { who = user, payload = body, path = URL_PATH } = {}) => {
  let r = request(app).post(path).set('x-user', JSON.stringify(who));
  if (token) r = r.set('X-Step-Up', token);
  return r.send(payload);
};

beforeEach(() => mockSeen.clear());

describe('requireAdminStepUp (A-03d, T3)', () => {
  test('refuses without a token: 403 STEP_UP_REQUIRED naming the tier and scope', async () => {
    const res = await call(null);
    expect(res.status).toBe(403);
    expect(res.body).toMatchObject({ error: 'STEP_UP_REQUIRED', details: { tier: 'T3', scope: SCOPE } });
  });

  test('accepts a token bound to this admin, session, scope and exact request', async () => {
    expect((await call(good())).status).toBe(200);
  });

  test('single use: the same token cannot be replayed even with the identical request', async () => {
    const token = good();
    expect((await call(token)).status).toBe(200);
    const again = await call(token);
    expect(again.status).toBe(403);
    expect(again.body.error).toBe('STEP_UP_INVALID');
  });

  test('a code for one action cannot authorise another: a changed body value is refused', async () => {
    const res = await call(good(), { payload: { newPassword: 'A-different-Password-77' } });
    expect(res.status).toBe(403);
    expect(res.body.error).toBe('STEP_UP_INVALID');
  });

  test('a token for another scope or another path is refused', async () => {
    expect((await call(good({ scope: 'admin.recovery_codes.regenerate' }))).body.error).toBe('STEP_UP_INVALID');
    const otherPathToken = good({ scope: 'admin.recovery_codes.regenerate', payloadHash: hashPayload({ method: 'POST', path: URL_PATH, body }) });
    expect((await call(otherPathToken, { path: '/api/admin/auth/other' })).status).toBe(403);
  });

  test('bound to the admin and the session: another admin or another login cannot use it', async () => {
    expect((await call(good(), { who: { adminId: 8, sid: 'fam-1' } })).body.error).toBe('STEP_UP_INVALID');
    expect((await call(good(), { who: { adminId: 7, sid: 'fam-2' } })).body.error).toBe('STEP_UP_INVALID');
    expect((await call(good(), { who: { adminId: 7 } })).body.error).toBe('STEP_UP_INVALID');
    expect((await call(good(), { who: {} })).body.error).toBe('STEP_UP_INVALID');
  });

  test('an expired token asks for a fresh confirmation (STEP_UP_REQUIRED), not a hard error', async () => {
    const expired = jwt.sign({ adminId: 7, sid: 'fam-1', scope: SCOPE, tier: 'T3', ph: 'x', jti: 'j1' }, process.env.JWT_SECRET_STEPUP, { expiresIn: -5, issuer: 'manzu', audience: 'admin-stepup' });
    expect((await call(expired)).body.error).toBe('STEP_UP_REQUIRED');
  });

  test('a pharmacy step-up token, a wrong-secret token, a non-T3 token and garbage are all STEP_UP_INVALID', async () => {
    const claims = { adminId: 7, sid: 'fam-1', scope: SCOPE, ph: hashPayload({ method: 'POST', path: URL_PATH, body }), jti: 'j2' };
    const pharmacy = jwt.sign({ ...claims, tier: 'T3' }, process.env.JWT_SECRET_STEPUP, { expiresIn: '5m', issuer: 'manzu', audience: 'stepup' });
    const wrongSecret = jwt.sign({ ...claims, tier: 'T3' }, 'some-other-secret-0123456789abcdef-0123456789', { expiresIn: '5m', issuer: 'manzu', audience: 'admin-stepup' });
    const notT3 = jwt.sign({ ...claims, tier: 'T2' }, process.env.JWT_SECRET_STEPUP, { expiresIn: '5m', issuer: 'manzu', audience: 'admin-stepup' });
    for (const token of [pharmacy, wrongSecret, notT3, 'garbage', 'a.b.c']) {
      expect((await call(token)).body.error).toBe('STEP_UP_INVALID');
    }
  });

  test('requiring a scope is mandatory and the policy tag is visible', () => {
    expect(() => requireAdminStepUp()).toThrow(TypeError);
    expect(requireAdminStepUp(SCOPE).policy).toEqual({ type: 'stepup', scope: SCOPE });
  });
});
