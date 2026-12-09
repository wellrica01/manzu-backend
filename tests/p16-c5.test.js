// tests/p16-c5.test.js
// P-16 C5: (1) a T3 step-up needs the PIN AND the device signature;
//          (2) POST /auth/login-challenge's service is enumeration-safe.
// Unit level: no database, no network (Doc 2 section 9.3).

const STEPUP_SECRET = 'stepup-test-secret-0123456789abcdef0123456789';
const JWT_SECRET = 'test-secret-0123456789abcdef0123456789abcdef-OK';


// step-up verifies the PIN through pin-crypto (v1/v2 aware), exactly like login.
jest.mock('../src/utils/pin-crypto', () => ({ verifyPin: jest.fn() }));
jest.mock('../src/domains/auth/pharmacy/pharmacy-auth.repository', () => ({
  findPharmacyUserById: jest.fn(),
  updatePharmacyUser: jest.fn(async () => ({})),
}));
jest.mock('../src/utils/env-validator', () => ({
  getSecretFor: (k) => {
    const key = String(k || '').toLowerCase();
    if (key.includes('stepup') || key.includes('step-up')) {
      return 'stepup-test-secret-0123456789abcdef0123456789';
    }
    if (key.includes('jwt')) {
      return 'test-secret-0123456789abcdef0123456789abcdef-OK';
    }
    return process.env[k];
  },
}));
jest.mock('../src/core/context/actor-context', () => ({ currentActor: () => null }));
jest.mock('../src/core/throttle', () => ({ hit: jest.fn(), reset: jest.fn(async () => {}) }));
jest.mock('../src/core/auth/lockout', () => ({
  computeLockout: jest.fn((n) => ({ lockedUntil: null, failures: n })),
  isLocked: jest.fn(() => false),
}));
jest.mock('../src/core/audit/security-event', () => ({ record: jest.fn(async () => {}) }));
jest.mock('../src/domains/auth/pharmacy/device-key.service', () => ({ verifyDeviceSignature: jest.fn() }));
jest.mock('../src/core/database/prisma', () => {
  const authChallenge = { updateMany: jest.fn(async () => ({ count: 0 })), create: jest.fn(async ({ data }) => data) };
  const p = {
    userDevice: { findUnique: jest.fn() },
    authChallenge,
    $transaction: jest.fn(async (fn) => fn({ authChallenge })),
  };
  return p;
});

const jwt = require('jsonwebtoken');
const { verifyPin } = require('../src/utils/pin-crypto');
const repository = require('../src/domains/auth/pharmacy/pharmacy-auth.repository');
const throttle = require('../src/core/throttle');
const prisma = require('../src/core/database/prisma');
const { verifyDeviceSignature } = require('../src/domains/auth/pharmacy/device-key.service');
const { issueStepUp } = require('../src/domains/auth/pharmacy/stepup.service');
const realDeviceKey = jest.requireActual('../src/domains/auth/pharmacy/device-key.service');
const lockout = require('../src/core/auth/lockout');
const securityEvent = require('../src/core/audit/security-event');

// clearMocks: true + restoreMocks: true in package.json wipe mock
// implementations before every test, so re-prime here. Env is set once,
// unconditionally, in tests/setup.js — this file must not touch it.
function resetEnvAndMocks() {
  jest.clearAllMocks();
  lockout.computeLockout.mockImplementation((n) => ({ lockedUntil: null, failures: n }));
  lockout.isLocked.mockReturnValue(false);
  securityEvent.record.mockResolvedValue(undefined);
}

describe('issueStepUp: T3 = PIN + device signature', () => {
  const base = { userId: 7, sessionId: 'sess-1', pin: '123456' };
  const sig = { scope: 'banking.update', signature: 'c2ln', nonce: 'n-1', deviceId: 'dev-1' };

  beforeEach(() => {
    resetEnvAndMocks();
    throttle.hit.mockResolvedValue({ allowed: true, retryAfterMs: 0, level: 0 });
    throttle.reset.mockResolvedValue(undefined);
    repository.findPharmacyUserById.mockResolvedValue({ id: 7, password: 'hash', failedAttempts: 0, lockedUntil: null });
    repository.updatePharmacyUser.mockResolvedValue({});
    verifyPin.mockResolvedValue(true);
    verifyDeviceSignature.mockResolvedValue({ ok: true });
  });

  test('T2 scope: PIN only, tier T2, no signature check', async () => {
    const r = await issueStepUp({ ...base, scope: 'team.manage' });
    expect(r.ok).toBe(true);
    expect(r.tier).toBe('T2');
    expect(verifyDeviceSignature).not.toHaveBeenCalled();
  });

  test('T3 with correct PIN and valid signature: tier T3 token bound to scope and session', async () => {
    const r = await issueStepUp({ ...base, ...sig });
    expect(r.ok).toBe(true);
    expect(r.tier).toBe('T3');
    expect(typeof r.expiresAt).toBe('string');
    const decoded = jwt.verify(r.token, STEPUP_SECRET, { issuer: 'manzu', audience: 'stepup' });
    expect(decoded).toMatchObject({ userId: 7, sid: 'sess-1', scope: 'banking.update', tier: 'T3' });
    expect(verifyDeviceSignature).toHaveBeenCalledWith({ userId: 7, deviceId: 'dev-1', nonce: 'n-1', signature: 'c2ln' });
  });

  test('T3 with a WRONG PIN is refused even when the signature is valid, and counts as a PIN failure', async () => {
    verifyPin.mockResolvedValue(false);
    const r = await issueStepUp({ ...base, ...sig });
    expect(r).toMatchObject({ ok: false, code: 'STEP_UP_INVALID' });
    expect(verifyDeviceSignature).not.toHaveBeenCalled();
    expect(repository.updatePharmacyUser).toHaveBeenCalledWith(7, expect.objectContaining({ failedAttempts: 1 }));
  });

  test('T3 with the right PIN but a bad signature: code passes through, no token, PIN failures untouched', async () => {
    verifyDeviceSignature.mockRejectedValue(Object.assign(new Error('Device not available'), { code: 'SIGNATURE_INVALID' }));
    const r = await issueStepUp({ ...base, ...sig });
    expect(r).toMatchObject({ ok: false, code: 'SIGNATURE_INVALID' });
    expect(r.token).toBeUndefined();
    expect(repository.updatePharmacyUser).not.toHaveBeenCalled();
    expect(throttle.reset).not.toHaveBeenCalled();
  });

  test('T3 without signature, nonce or deviceId: APPROVAL_REQUIRED before any PIN attempt is counted', async () => {
    for (const missing of ['signature', 'nonce', 'deviceId']) {
      const args = { ...base, ...sig, [missing]: undefined };
      const r = await issueStepUp(args);
      expect(r).toMatchObject({ ok: false, code: 'APPROVAL_REQUIRED' });
    }
    expect(throttle.hit).not.toHaveBeenCalled();
    expect(verifyPin).not.toHaveBeenCalled();
  });

  test('T3 still needs a PIN: signature alone is not enough', async () => {
    const r = await issueStepUp({ ...base, ...sig, pin: '' });
    expect(r).toMatchObject({ ok: false, code: 'STEP_UP_INVALID' });
    expect(verifyDeviceSignature).not.toHaveBeenCalled();
  });

  test('T3 attempts share the step-up throttle', async () => {
    throttle.hit.mockResolvedValue({ allowed: false, retryAfterMs: 5000, level: 1 });
    const r = await issueStepUp({ ...base, ...sig });
    expect(r).toMatchObject({ ok: false, code: 'RATE_LIMITED' });
    expect(verifyPin).not.toHaveBeenCalled();
  });
});

describe('issueLoginChallenge: enumeration-safe nonce for device-bound login', () => {
  const authChallenge = () => prisma.authChallenge;

  beforeEach(() => {
    resetEnvAndMocks();
    prisma.userDevice.findUnique.mockResolvedValue(undefined);
    prisma.authChallenge.create.mockImplementation(async ({ data }) => data);
    prisma.authChallenge.updateMany.mockResolvedValue({ count: 0 });
    prisma.$transaction.mockImplementation(async (fn) => fn({ authChallenge: prisma.authChallenge }));
  });

  test('real challenge, stored, when the user exists and the device has an active key', async () => {
    prisma.userDevice.findUnique.mockResolvedValue({ publicKey: '-----BEGIN PUBLIC KEY-----\nx\n-----END PUBLIC KEY-----\n', revokedAt: null });
    const r = await realDeviceKey.issueLoginChallenge({ userId: 7, deviceId: 'dev-1' });
    expect(authChallenge().create).toHaveBeenCalledTimes(1);
    expect(authChallenge().create.mock.calls[0][0].data).toMatchObject({ userId: 7, deviceId: 'dev-1', nonce: r.nonce });
  });

  test.each([
    ['unknown email', null, undefined],
    ['device row missing', 7, null],
    ['device has no key', 7, { publicKey: null, revokedAt: null }],
    ['device revoked', 7, { publicKey: 'pem', revokedAt: new Date() }],
  ])('decoy, nothing stored: %s', async (_label, userId, device) => {
    prisma.userDevice.findUnique.mockResolvedValue(device);
    const r = await realDeviceKey.issueLoginChallenge({ userId, deviceId: 'dev-1' });
    expect(authChallenge().create).not.toHaveBeenCalled();
    expect(typeof r.nonce).toBe('string');
    expect(r.expiresAt).toBeInstanceOf(Date);
  });

  test('decoy and real responses look the same: same nonce length, ~60s expiry', async () => {
    prisma.userDevice.findUnique.mockResolvedValue({ publicKey: 'pem', revokedAt: null });
    const real = await realDeviceKey.issueLoginChallenge({ userId: 7, deviceId: 'dev-1' });
    const decoy = await realDeviceKey.issueLoginChallenge({ userId: null, deviceId: 'dev-1' });
    expect(decoy.nonce.length).toBe(real.nonce.length);
    expect(decoy.nonce).not.toBe(real.nonce);
    const delta = decoy.expiresAt.getTime() - Date.now();
    expect(delta).toBeGreaterThan(55_000);
    expect(delta).toBeLessThanOrEqual(60_500);
  });

  test('a missing X-Device-Id is a 400', async () => {
    await expect(realDeviceKey.issueLoginChallenge({ userId: 7, deviceId: null })).rejects.toMatchObject({ status: 400, code: 'VALIDATION_ERROR' });
  });
});