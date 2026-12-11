const request = require('supertest');
const express = require('express');

jest.mock('../src/middleware/rate-limiting', () => ({ authLimiter: (req, res, next) => next() }));
jest.mock('../src/domains/auth/admin/admin-invitation.service', () => ({
  inspect: jest.fn(), setPassword: jest.fn(), beginMfa: jest.fn(), complete: jest.fn(),
}));

const service = require('../src/domains/auth/admin/admin-invitation.service');
const router = require('../src/routes/admin-invitations');

const app = express();
app.use(express.json());
app.use('/api/admin/invitations', router);

const TOKEN = 'T'.repeat(43);
beforeEach(() => jest.clearAllMocks());

const routes = [
  ['/inspect', 'inspect', { token: TOKEN }],
  ['/password', 'setPassword', { token: TOKEN, password: 'Xk9#mQ2vLp8wZr4T' }],
  ['/mfa/begin', 'beginMfa', { token: TOKEN }],
  ['/complete', 'complete', { token: TOKEN, code: '123456' }],
];

describe.each(routes)('POST %s', (path, method, body) => {
  const url = '/api/admin/invitations' + path;

  test('passes the validated body to the service and returns its result, never cacheable', async () => {
    service[method].mockResolvedValue({ ok: 'result' });
    const res = await request(app).post(url).send(body);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: 'result' });
    expect(res.headers['cache-control']).toBe('no-store');
    expect(service[method]).toHaveBeenCalledWith(body);
  });

  test('a missing, short or extra field is a 400 that never reaches the service', async () => {
    for (const bad of [{}, { ...body, token: 'short' }, { ...body, extra: 1 }]) {
      const res = await request(app).post(url).send(bad);
      expect(res.status).toBe(400);
      expect(res.body.error).toBe('VALIDATION_ERROR');
    }
    expect(service[method]).not.toHaveBeenCalled();
  });

  test('an invalid link is the generic 400 INVITATION_INVALID', async () => {
    service[method].mockRejectedValue(Object.assign(new Error('x'), { status: 400, code: 'INVITATION_INVALID' }));
    const res = await request(app).post(url).send(body);
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('INVITATION_INVALID');
  });

  test('an unexpected error is a generic 500 with no internal message', async () => {
    const spy = jest.spyOn(console, 'error').mockImplementation(() => {});
    try {
      service[method].mockRejectedValue(new Error('connection string postgres://secret'));
      const res = await request(app).post(url).send(body);
      expect(res.status).toBe(500);
      expect(JSON.stringify(res.body)).not.toContain('postgres://secret');
    } finally { spy.mockRestore(); }
  });
});

describe('specific behaviour', () => {
  test('a refused password returns the reason and the estimator suggestions', async () => {
    service.setPassword.mockRejectedValue(Object.assign(new Error('too weak'), { status: 400, code: 'PASSWORD_REJECTED', reason: 'TOO_WEAK', suggestions: ['Add a word'] }));
    const res = await request(app).post('/api/admin/invitations/password').send({ token: TOKEN, password: 'x' });
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ error: 'PASSWORD_REJECTED', details: { reason: 'TOO_WEAK', suggestions: ['Add a word'] } });
  });

  test('MFA throttling surfaces as 429 with Retry-After', async () => {
    service.complete.mockRejectedValue(Object.assign(new Error('slow down'), { status: 429, code: 'RATE_LIMITED', retryAfterMs: 61000 }));
    const res = await request(app).post('/api/admin/invitations/complete').send({ token: TOKEN, code: '123456' });
    expect(res.status).toBe(429);
    expect(res.headers['retry-after']).toBe('61');
  });

  test('the token is never accepted from the URL or query string', async () => {
    const res = await request(app).post('/api/admin/invitations/inspect?token=' + TOKEN).send({});
    expect(res.status).toBe(400);
    expect(service.inspect).not.toHaveBeenCalled();
    expect((await request(app).get('/api/admin/invitations/' + TOKEN)).status).toBe(404);
  });
});
