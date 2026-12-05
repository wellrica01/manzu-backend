jest.mock('../src/core/database/prisma', () => ({
  userDevice: {
    upsert: jest.fn(),
    findUnique: jest.fn(),
  },
}));

const { Prisma } = require('@prisma/client');
const prisma = require('../src/core/database/prisma');
const repository = require('../src/domains/auth/pharmacy/pharmacy-session.repository');

describe('pharmacy-session.repository device compound key', () => {
  const identity = {
    actorType: 'pharmacy_user',
    actorId: 17,
    deviceId: 'test-device-uuid',
  };

  const expectedWhere = {
    actorType_actorId_deviceId: identity,
  };

  beforeEach(() => {
    jest.clearAllMocks();
    prisma.userDevice.upsert.mockResolvedValue({ id: 1 });
    prisma.userDevice.findUnique.mockResolvedValue({ id: 1 });
  });

  test('generated Prisma metadata declares the expected compound unique fields', () => {
    const model = Prisma.dmmf.datamodel.models.find(
      (item) => item.name === 'UserDevice'
    );

    expect(model).toBeDefined();
    expect(model.uniqueFields).toContainEqual([
      'actorType',
      'actorId',
      'deviceId',
    ]);
  });

  test('upsertDevice uses the generated compound selector', async () => {
    await repository.upsertDevice(identity);

    expect(prisma.userDevice.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expectedWhere,
      })
    );
  });

  test('findDevice uses the generated compound selector', async () => {
    await repository.findDevice(identity);

    expect(prisma.userDevice.findUnique).toHaveBeenCalledWith({
      where: expectedWhere,
    });
  });
});
