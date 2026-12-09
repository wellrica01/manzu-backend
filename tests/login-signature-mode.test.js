// SEC_LOGIN_SIGNATURE: off (default) | log | enforce. Pure decision + active-key lookup.
const mockPrisma = { userDevice: { findUnique: jest.fn() } };
jest.mock('../src/core/database/prisma', () => mockPrisma);

const { loginSignatureDecision, deviceHasActiveKey } = require('../src/domains/auth/pharmacy/device-key.service');

describe('loginSignatureDecision', () => {
  const keyed = { hasSignature: false, hasActiveKey: true };

  it('does nothing when off or unset (the default)', () => {
    expect(loginSignatureDecision({ mode: undefined, ...keyed })).toBe('allow');
    expect(loginSignatureDecision({ mode: 'off', ...keyed })).toBe('allow');
    expect(loginSignatureDecision({ mode: 'bogus', ...keyed })).toBe('allow');
  });
  it('log: records but lets a PIN-only login from a keyed phone through', () => {
    expect(loginSignatureDecision({ mode: 'log', ...keyed })).toBe('log');
  });
  it('enforce: blocks PIN-only from a keyed phone', () => {
    expect(loginSignatureDecision({ mode: 'enforce', ...keyed })).toBe('block');
    expect(loginSignatureDecision({ mode: 'ENFORCE', ...keyed })).toBe('block');
  });
  it('never blocks a signed login, or a phone with no active key', () => {
    expect(loginSignatureDecision({ mode: 'enforce', hasSignature: true, hasActiveKey: true })).toBe('allow');
    expect(loginSignatureDecision({ mode: 'enforce', hasSignature: false, hasActiveKey: false })).toBe('allow');
  });
});

describe('deviceHasActiveKey', () => {
  beforeEach(() => mockPrisma.userDevice.findUnique.mockReset());

  it('is true only for a registered, non-revoked key', async () => {
    mockPrisma.userDevice.findUnique.mockResolvedValue({ publicKey: 'PEM', revokedAt: null });
    expect(await deviceHasActiveKey({ userId: 1, deviceId: 'd' })).toBe(true);
    mockPrisma.userDevice.findUnique.mockResolvedValue({ publicKey: 'PEM', revokedAt: new Date() });
    expect(await deviceHasActiveKey({ userId: 1, deviceId: 'd' })).toBe(false);
    mockPrisma.userDevice.findUnique.mockResolvedValue({ publicKey: null, revokedAt: null });
    expect(await deviceHasActiveKey({ userId: 1, deviceId: 'd' })).toBe(false);
    mockPrisma.userDevice.findUnique.mockResolvedValue(null);
    expect(await deviceHasActiveKey({ userId: 1, deviceId: 'd' })).toBe(false);
  });
  it('is false without a user or device id, without touching the database', async () => {
    expect(await deviceHasActiveKey({ userId: 1, deviceId: null })).toBe(false);
    expect(mockPrisma.userDevice.findUnique).not.toHaveBeenCalled();
  });
});
