// V16: pin the team-list select so credential fields cannot leak into the
// GET /pharmacy/users response if the repository is edited later.

jest.mock('../src/core/database/prisma', () => ({
  pharmacyUser: { findMany: jest.fn() },
}));

const prisma = require('../src/core/database/prisma');
const repository = require('../src/domains/pharmacy/users/pharmacy-users.repository');

const PHARMACY_ID = 7;

const SAFE_FIELDS = [
  'id', 'name', 'email', 'role', 'status', 'lastLoginAt',
  'phone', 'invitedAt', 'suspendedAt', 'removedAt', 'removedLabel', 'mustChangePin',
];

const FORBIDDEN_FIELDS = [
  'password', 'pinHashVersion', 'tokenVersion', 'failedAttempts',
  'lastLoginIp', 'codeHash', 'licenceNumber', 'licenceVerifiedAt',
];

describe('findPharmacyUsers select (V16)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    prisma.pharmacyUser.findMany.mockResolvedValue([]);
  });

  test('selects only the safe team-list fields', async () => {
    await repository.findPharmacyUsers(PHARMACY_ID);
    expect(prisma.pharmacyUser.findMany).toHaveBeenCalledTimes(1);
    const arg = prisma.pharmacyUser.findMany.mock.calls[0][0];
    expect(arg.where).toEqual({ pharmacyId: PHARMACY_ID });
    expect(arg.select).toBeDefined();
    const selected = Object.keys(arg.select).sort();
    expect(selected).toEqual([...SAFE_FIELDS].sort());
  });

  test('select never includes a credential or secret field', async () => {
    await repository.findPharmacyUsers(PHARMACY_ID);
    const select = prisma.pharmacyUser.findMany.mock.calls[0][0].select;
    for (const f of FORBIDDEN_FIELDS) {
      expect(select[f]).toBeUndefined();
    }
  });
});