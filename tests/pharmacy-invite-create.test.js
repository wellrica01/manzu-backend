'use strict';
// P-06b: POST /auth/users creates an INVITED pharmacy user and issues the
// first invite code. No PIN: the invitee sets it at POST /auth/invite/accept
// (Doc 2 §5.2). Route lives in src/routes/auth.js next to /invite/accept.

process.env.NODE_ENV = 'test';
process.env.SEC_ENFORCE = 'enforce';
delete process.env.SEC_ENFORCE_GROUPS;

const mockAuthService = { createInvitedUser: jest.fn() };

jest.mock('../src/core/database/prisma', () => ({}));

jest.mock('../src/middleware/auth', () => ({
  authenticatePharmacy: (req, res, next) => {
    const role = req.get('x-test-role');
    if (!role) return res.status(401).json({ error: 'NO_TOKEN' });
    req.user = { userId: 11, pharmacyId: 100, role, sid: 's-1' };
    return next();
  },
  authorizeRoles: (allowed) => (req, res, next) => {
    if (!allowed.includes(req.user.role)) return res.status(403).json({ error: 'FORBIDDEN' });
    return next();
  },
}));

jest.mock('../src/core/authz/require-capability', () => ({
  requireCapability: () => (_req, _res, next) => next(),
}));
jest.mock('../src/core/authz/public-route', () => ({
  publicRoute: () => (_req, _res, next) => next(),
}));
jest.mock('../src/core/authz/require-stepup', () => ({
  requireStepUp: () => (_req, _res, next) => next(),
}));

jest.mock('../src/core/throttle', () => ({ hit: async () => ({ count: 1 }) }));
jest.mock('../src/core/detection/evaluator', () => ({ evaluateInline: async () => [] }));
jest.mock('../src/domains/pharmacy/detection/alert.service', () => ({ deliver: async () => {} }));
jest.mock('../src/core/audit/security-event', () => ({ record: async () => {} }));
jest.mock('../src/utils/audit-logger', () => ({ createAuditLog: jest.fn() }));

jest.mock('../src/middleware/rate-limiting', () => ({
  authLimiter: (_req, _res, next) => next(),
  registerLimiter: (_req, _res, next) => next(),
}));

jest.mock('../src/domains/auth/pharmacy/stepup.service', () => ({ issueStepUp: jest.fn() }));
jest.mock('../src/domains/auth/pharmacy/pharmacy-session.service', () => ({
  deviceInfoFromRequest: () => ({}),
  deviceIdFromRequest: () => null,
  ipFromRequest: () => '127.0.0.1',
}));
jest.mock('../src/domains/auth/admin/admin-auth.service', () => ({ loginAdmin: jest.fn() }));
jest.mock('../src/domains/auth/pharmacy/actor-payload', () => ({ buildActorPayload: jest.fn() }));

jest.mock('../src/domains/auth/pharmacy/pharmacy-auth.service', () => mockAuthService);

const express = require('express');
const request = require('supertest');
const authRouter = require('../src/routes/auth');

const app = express();
app.use(express.json());
app.use('/api/auth', authRouter);

const post = (role, body) => {
  const r = request(app).post('/api/auth/users');
  return role ? r.set('x-test-role', role).send(body) : r.send(body);
};

const VALID_BODY = { name: 'Amina Bello', email: 'amina@example.com', role: 'PHARMACIST' };

beforeEach(() => {
  jest.spyOn(console, 'error').mockImplementation(() => {});
  mockAuthService.createInvitedUser.mockReset();
});

describe('POST /auth/users (create invited user, P-06b)', () => {
  test('MANAGER gets 201 with user + code + expiresAt', async () => {
    const expiresAt = new Date('2026-12-07T00:00:00.000Z');
    mockAuthService.createInvitedUser.mockResolvedValue({
      user: { id: 42, name: 'Amina Bello', email: 'amina@example.com', role: 'PHARMACIST', status: 'INVITED', invitedAt: expiresAt },
      code: 'ABCD2345',
      expiresAt,
    });

    const res = await post('MANAGER', VALID_BODY).expect(201);

    expect(res.body.message).toBe('Invite created');
    expect(res.body.user).toMatchObject({ id: 42, status: 'INVITED', role: 'PHARMACIST' });
    expect(res.body.code).toBe('ABCD2345');
    expect(res.body.expiresAt).toBe('2026-12-07T00:00:00.000Z');
    expect(mockAuthService.createInvitedUser).toHaveBeenCalledWith({
      name: 'Amina Bello',
      email: 'amina@example.com',
      role: 'PHARMACIST',
      pharmacyId: 100,
      createdById: 11,
    });
  });

  test.each(['STAFF', 'TECHNICIAN', 'PHARMACIST'])('%s gets 403 and the service is not called', async (role) => {
    await post(role, VALID_BODY).expect(403);
    expect(mockAuthService.createInvitedUser).not.toHaveBeenCalled();
  });

  test('no token is 401', async () => {
    await post(null, VALID_BODY).expect(401);
    expect(mockAuthService.createInvitedUser).not.toHaveBeenCalled();
  });

  test('unknown role is 400 VALIDATION_ERROR', async () => {
    const res = await post('MANAGER', { ...VALID_BODY, role: 'ADMIN' }).expect(400);
    expect(res.body.error).toBe('VALIDATION_ERROR');
    expect(mockAuthService.createInvitedUser).not.toHaveBeenCalled();
  });

  test('missing email is 400 VALIDATION_ERROR', async () => {
    await post('MANAGER', { name: 'Amina', role: 'STAFF' }).expect(400);
    expect(mockAuthService.createInvitedUser).not.toHaveBeenCalled();
  });

  test('409 EMAIL_IN_USE when the service throws the conflict', async () => {
    const conflict = Object.assign(new Error('A user with this email already exists'), {
      status: 409,
      code: 'EMAIL_IN_USE',
    });
    mockAuthService.createInvitedUser.mockRejectedValue(conflict);

    const res = await post('MANAGER', VALID_BODY).expect(409);
    expect(res.body.error).toBe('EMAIL_IN_USE');
  });
});