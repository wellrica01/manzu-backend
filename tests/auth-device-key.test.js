// tests/auth-device-key.test.js
// P-16 C3: POST /auth/devices/:id/key. Generates a real ECDSA P-256 key
// pair with Node's crypto; signs a nonce; asserts the key is stored.

process.env.JWT_SECRET = 'test-secret-0123456789abcdef0123456789abcdef-OK';

const crypto = require('crypto');

const mockChallenges = [];
const mockDevices = [
  { id: 10, actorType: 'pharmacy_user', actorId: 42, deviceId: 'dev-1', publicKey: null, revokedAt: null },
];

jest.mock('../src/core/database/prisma', () => ({
  authChallenge: {
    updateMany: jest.fn(async ({ where, data }) => {
      let n = 0;
      for (const c of mockChallenges) {
        if (c.userId === where.userId && c.deviceId === where.deviceId && c.usedAt === null) {
          c.usedAt = data.usedAt; n++;
        }
      }
      return { count: n };
    }),
    create: jest.fn(async ({ data }) => {
      mockChallenges.push({ id: mockChallenges.length + 1, ...data, usedAt: null, createdAt: new Date() });
      return data;
    }),
    findFirst: jest.fn(async ({ where }) =>
      mockChallenges.find((c) =>
        c.userId === where.userId && c.deviceId === where.deviceId && c.nonce === where.nonce && c.usedAt === null,
      ) || null,
    ),
    update: jest.fn(async ({ where, data }) => {
      const c = mockChallenges.find((x) => x.id === where.id);
      if (c) Object.assign(c, data);
      return c;
    }),
  },
  userDevice: {
    findUnique: jest.fn(async ({ where }) => {
      if (where.id) return mockDevices.find((d) => d.id === where.id) || null;
      const key = where.actorType_actorId_deviceId;
      return mockDevices.find((d) => d.actorType === key.actorType && d.actorId === key.actorId && d.deviceId === key.deviceId) || null;
    }),
    update: jest.fn(async ({ where, data }) => {
      const d = mockDevices.find((x) => x.id === where.id);
      if (d) Object.assign(d, data);
      return d;
    }),
  },
  $transaction: jest.fn(async (fn) => fn(require('../src/core/database/prisma'))),
}));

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

const request = require('supertest');
const express = require('express');
const app = express();
app.use(express.json());
app.use('/api/auth', require('../src/routes/auth'));

function generateKeyPair() {
  return crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
}

function publicKeyPem(kp) {
  return kp.publicKey.export({ type: 'spki', format: 'pem' });
}

function sign(nonce, kp) {
  const signer = crypto.createSign('SHA256');
  signer.update(nonce);
  signer.end();
  return signer.sign(kp.privateKey).toString('base64');
}

async function getChallenge(deviceId) {
  const r = await request(app).post('/api/auth/challenge').set('X-Device-Id', deviceId).send({});
  return r.body.nonce;
}

describe('POST /api/auth/devices/:id/key', () => {
  beforeEach(() => {
    mockChallenges.length = 0;
    mockDevices[0].publicKey = null;
  });

  test('registers a valid self-signed public key', async () => {
    const kp = generateKeyPair();
    const nonce = await getChallenge('dev-1');
    const r = await request(app)
      .post('/api/auth/devices/10/key')
      .set('X-Device-Id', 'dev-1')
      .send({ publicKey: publicKeyPem(kp), signature: sign(nonce, kp), nonce });
    expect(r.status).toBe(200);
    expect(mockDevices[0].publicKey).toBe(publicKeyPem(kp));
  });

  test('rejects a signature from a different key', async () => {
    const kp1 = generateKeyPair();
    const kp2 = generateKeyPair();
    const nonce = await getChallenge('dev-1');
    const r = await request(app)
      .post('/api/auth/devices/10/key')
      .set('X-Device-Id', 'dev-1')
      .send({ publicKey: publicKeyPem(kp1), signature: sign(nonce, kp2), nonce });
    expect(r.status).toBe(403);
    expect(r.body.error).toBe('STEP_UP_INVALID');
    expect(mockDevices[0].publicKey).toBeNull();
  });

  test('rejects a nonce that was never issued', async () => {
    const kp = generateKeyPair();
    const r = await request(app)
      .post('/api/auth/devices/10/key')
      .set('X-Device-Id', 'dev-1')
      .send({ publicKey: publicKeyPem(kp), signature: sign('madeup', kp), nonce: 'madeup' });
    expect(r.status).toBe(403);
    expect(r.body.error).toBe('STEP_UP_INVALID');
  });

  test('rejects a device row that does not match the X-Device-Id header', async () => {
    const kp = generateKeyPair();
    const nonce = await getChallenge('dev-2');
    const r = await request(app)
      .post('/api/auth/devices/10/key')
      .set('X-Device-Id', 'dev-2')
      .send({ publicKey: publicKeyPem(kp), signature: sign(nonce, kp), nonce });
    expect(r.status).toBe(404);
    expect(r.body.error).toBe('NOT_FOUND');
  });
});