// tests/auth-challenge.test.js
// P-16 C2: POST /auth/challenge. Mocks the auth middleware and prisma.

process.env.JWT_SECRET = 'test-secret-0123456789abcdef0123456789abcdef-OK';

jest.mock('../src/core/database/prisma', () => {
  const challenges = [];
  return {
    authChallenge: {
      updateMany: jest.fn(async ({ where, data }) => {
        let n = 0;
        for (const c of challenges) {
          if (c.userId === where.userId && c.deviceId === where.deviceId && c.usedAt === null) {
            c.usedAt = data.usedAt; n += 1;
          }
        }
        return { count: n };
      }),
      create: jest.fn(async ({ data }) => { challenges.push({ ...data, id: challenges.length + 1, usedAt: null }); return data; }),
      findFirst: jest.fn(async ({ where }) => challenges.find((c) => c.userId === where.userId && c.deviceId === where.deviceId && c.nonce === where.nonce && c.usedAt === null) || null),
      update: jest.fn(async ({ where, data }) => {
        const c = challenges.find((x) => x.id === where.id);
        if (c) Object.assign(c, data);
        return c;
      }),
    },
    $transaction: jest.fn(async (fn) => fn({ authChallenge: require('../src/core/database/prisma').authChallenge })),
    _challenges: challenges,
  };
});

const request = require('supertest');
const express = require('express');

jest.mock('../src/middleware/auth', () => ({
  authenticatePharmacy: (req, _res, next) => {
    req.user = { userId: 42, pharmacyId: 7, role: 'MANAGER', sid: 'sess-1', capabilities: ['self.devices'] };
    next();
  },
  authorizeRoles: () => (_req, _res, next) => next(),
}));
jest.mock('../src/core/authz/require-capability', () => ({ requireCapability: () => (_req, _res, next) => next() }));
jest.mock('../src/core/authz/public-route', () => ({ publicRoute: () => (_req, _res, next) => next() }));
jest.mock('../src/core/authz/require-stepup', () => ({ requireStepUp: () => (_req, _res, next) => next() }));
jest.mock('../src/core/throttle', () => ({ hit: jest.fn(async () => ({ allowed: true, retryAfterMs: 0, count: 1, level: 0 })) }));
jest.mock('../src/domains/auth/pharmacy/stepup.service', () => ({ issueStepUp: jest.fn(), isT3Scope: jest.fn(() => false) }));
jest.mock('../src/domains/auth/pharmacy/pharmacy-session.service', () => ({
  deviceInfoFromRequest: () => ({}),
  deviceIdFromRequest: (req) => req.headers['x-device-id'] || null,
  ipFromRequest: () => '127.0.0.1',
}));
jest.mock('../src/domains/auth/pharmacy/pharmacy-auth.service', () => ({}));
jest.mock('../src/domains/auth/admin/admin-auth.service', () => ({}));
jest.mock('../src/domains/auth/pharmacy/actor-payload', () => ({ buildActorPayload: jest.fn() }));
jest.mock('../src/middleware/rate-limiting', () => ({ authLimiter: (req, res, next) => next(), registerLimiter: (req, res, next) => next() }));
jest.mock('../src/utils/audit-logger', () => ({ createAuditLog: jest.fn() }));
jest.mock('../src/core/detection/evaluator', () => ({ evaluateInline: async () => [] }));
jest.mock('../src/domains/pharmacy/detection/alert.service', () => ({ deliver: async () => {} }));
jest.mock('../src/core/audit/security-event', () => ({ record: async () => {} }));
jest.mock('../src/routes/pharmacy-activity', () => require('express').Router());

const app = express();
app.use(express.json());
app.use('/api/auth', require('../src/routes/auth'));

describe('POST /api/auth/challenge', () => {
  test('requires X-Device-Id', async () => {
    const r = await request(app).post('/api/auth/challenge').send({});
    expect(r.status).toBe(400);
    expect(r.body.error).toBe('VALIDATION_ERROR');
  });

  test('returns a nonce and expiresAt ~60s out', async () => {
    const r = await request(app).post('/api/auth/challenge').set('X-Device-Id', 'dev-1').send({});
    expect(r.status).toBe(200);
    expect(typeof r.body.nonce).toBe('string');
    expect(r.body.nonce.length).toBeGreaterThan(20);
    const delta = new Date(r.body.expiresAt).getTime() - Date.now();
    expect(delta).toBeGreaterThan(55_000);
    expect(delta).toBeLessThanOrEqual(60_500);
  });

  test('a second challenge for the same device replaces the first', async () => {
    const r1 = await request(app).post('/api/auth/challenge').set('X-Device-Id', 'dev-2').send({});
    const r2 = await request(app).post('/api/auth/challenge').set('X-Device-Id', 'dev-2').send({});
    expect(r1.status).toBe(200);
    expect(r2.status).toBe(200);
    expect(r1.body.nonce).not.toBe(r2.body.nonce);
  });
});