// The success path of acceptInvite must return the pharmacy. It once returned
// pharmacy: undefined (the by-id lookup does not include the relation), which made
// POST /auth/invite/accept answer 500 after the account was already activated.

process.env.PIN_PEPPER = 'test-pepper-0123456789abcdef0123456789abcdef';
process.env.INVITE_PEPPER = 'test-invite-pepper-0123456789abcdef0123456789abcdef';

const pharmacy = { id: 2, name: 'Test Pharmacy', status: 'ACTIVE', isActive: true };
const userWithPharmacy = { id: 42, email: 'a@x.com', name: 'A', role: 'pharmacist', pharmacyId: 2, Pharmacy: pharmacy };

const mockRepo = {
  findPharmacyUserByEmail: jest.fn(),
  findPharmacyUserById: jest.fn(),
  findInviteByHash: jest.fn(),
  incrementInviteAttempts: jest.fn(),
  executeTransaction: jest.fn(),
};
jest.mock('../src/domains/auth/pharmacy/pharmacy-auth.repository', () => mockRepo);
const mockSessionService = {
  startSession: jest.fn(),
  revokeAllForUser: jest.fn(),
  bumpTokenVersionAndRevoke: jest.fn(),
};
jest.mock('../src/domains/auth/pharmacy/pharmacy-session.service', () => mockSessionService);
jest.mock('../src/utils/audit-logger', () => ({ createAuditLog: jest.fn() }));
jest.mock('../src/core/throttle', () => ({ check: jest.fn(), record: jest.fn() }));

const service = require('../src/domains/auth/pharmacy/pharmacy-auth.service');

beforeEach(() => {
  // Set per test: the project's jest config resets mock implementations between tests.
  mockRepo.findPharmacyUserByEmail.mockResolvedValue(userWithPharmacy);
  // The real by-id lookup has no Pharmacy relation: this is what caused the 500.
  mockRepo.findPharmacyUserById.mockResolvedValue({ id: 42, email: 'a@x.com', pharmacyId: 2 });
  mockRepo.executeTransaction.mockImplementation(async (fn) =>
    fn({ pharmacyUser: { update: jest.fn() }, pharmacyUserInvite: { update: jest.fn() } }));
  mockSessionService.startSession.mockResolvedValue({ token: 'jwt', refreshToken: 'rt' });
});

test('acceptInvite returns the pharmacy so the route can build the response', async () => {
  mockRepo.findInviteByHash.mockResolvedValue({
    id: 1, userId: 42, usedAt: null, attempts: 0,
    expiresAt: new Date(Date.now() + 3600 * 1000),
    PharmacyUser: { email: 'a@x.com' },
  });
  const result = await service.acceptInvite({ email: 'a@x.com', code: 'ABCDEFGH', pin: '482937', deviceInfo: 'Pixel', meta: {} });
  expect(result.pharmacy).toBeDefined();
  expect(result.pharmacy.id).toBe(2);
  expect(result.token).toBe('jwt');
  expect(result.user.email).toBe('a@x.com');
});
