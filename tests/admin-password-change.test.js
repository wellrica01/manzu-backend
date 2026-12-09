process.env.ADMIN_PASSWORD_PEPPER = 'test-admin-pepper-0123456789abcdef-0123456789';

const adminPassword = require('../src/core/auth/admin-password');
const { createAdminPasswordService } = require('../src/core/auth/admin-password-change');
const { PasswordPolicyError } = require('../src/core/auth/admin-password-policy');

const actor = { type: 'admin', id: 7, label: 'owner@manzu.ng', role: 'SUPER_ADMIN' };
const NEW_PW = 'Xk9#mQ2vLp8wZr4T';

async function setup({ history = [], admin = {}, policyImpl, recordImpl } = {}) {
  const currentHash = await adminPassword.hashPassword('Current-Password-Phrase-1');
  const row = { id: 7, email: 'owner@manzu.ng', name: 'Owner', password: currentHash, passwordHashVersion: 2, disabledAt: null, ...admin };
  const calls = { update: [], revoke: [], create: [], deleted: [], records: [] };
  const tx = {
    adminUser: { update: jest.fn(async (args) => { calls.update.push(args); return { tokenVersion: 4 }; }) },
    adminRefreshToken: { updateMany: jest.fn(async (args) => { calls.revoke.push(args); }) },
    adminPasswordHistory: {
      create: jest.fn(async (args) => { calls.create.push(args); }),
      findMany: jest.fn(async () => [{ id: 101 }, { id: 102 }]),
      deleteMany: jest.fn(async (args) => { calls.deleted.push(args); }),
    },
  };
  const prisma = {
    adminUser: { findUnique: jest.fn(async () => row) },
    adminPasswordHistory: { findMany: jest.fn(async () => history) },
    $transaction: jest.fn(async (fn) => fn(tx)),
  };
  const policy = { evaluatePassword: policyImpl || jest.fn(async () => ({ score: 4, breachChecked: true, needsRecheck: false })) };
  const record = recordImpl || jest.fn(async (db, event, ctx) => { calls.records.push({ db, event, ctx }); });
  const now = () => new Date('2026-12-10T10:00:00Z');
  const service = createAdminPasswordService({ prisma, policy, hasher: adminPassword, record, now });
  return { service, prisma, tx, calls, policy, record, row };
}

describe('setPassword (A-03a)', () => {
  test('writes v2, bumps tokenVersion, revokes every live session, records history and audits - in one transaction', async () => {
    const { service, prisma, tx, calls } = await setup();
    const result = await service.setPassword({ adminId: 7, newPassword: NEW_PW, via: 'change', actor });

    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    expect(result).toEqual({ adminId: 7, tokenVersion: 4, needsRecheck: false });

    const data = calls.update[0].data;
    expect(data.passwordHashVersion).toBe(2);
    expect(data.tokenVersion).toEqual({ increment: 1 });
    expect(data.passwordChangedAt).toEqual(new Date('2026-12-10T10:00:00Z'));
    expect(data.passwordNeedsRecheck).toBe(false);
    expect(await adminPassword.verifyPassword(NEW_PW, data.password, 2)).toBe(true);

    expect(calls.revoke[0]).toEqual({ where: { adminId: 7, revokedAt: null }, data: { revokedAt: new Date('2026-12-10T10:00:00Z') } });
    expect(calls.create[0].data).toMatchObject({ adminId: 7, hash: data.password, version: 2 });
    expect(tx.adminPasswordHistory.findMany).toHaveBeenCalledWith(expect.objectContaining({ skip: 5 }));
    expect(calls.deleted[0]).toEqual({ where: { id: { in: [101, 102] } } });
  });

  test('the audit event is written on the transaction client and never carries a password or hash', async () => {
    const { service, tx, calls } = await setup();
    await service.setPassword({ adminId: 7, newPassword: NEW_PW, via: 'invite', actor });
    const { db, event, ctx } = calls.records[0];
    expect(db).toBe(tx);
    expect(event).toMatchObject({ action: 'admin.password.changed', entityId: 7, visibility: 'admin', after: { via: 'invite', revokedSessions: true } });
    expect(JSON.stringify(event)).not.toContain(NEW_PW);
    expect(JSON.stringify(event)).not.toMatch(/\$2[aby]\$/);
    expect(ctx).toEqual({ actor });
  });

  test('fail-closed: if the audit write throws, the transaction rejects and the caller sees the error', async () => {
    const { service } = await setup({ recordImpl: jest.fn(async () => { throw new Error('audit down'); }) });
    await expect(service.setPassword({ adminId: 7, newPassword: NEW_PW, via: 'change', actor })).rejects.toThrow('audit down');
  });

  test('revokeSessions:false leaves sessions alone (used only when the caller re-issues one)', async () => {
    const { service, tx } = await setup();
    await service.setPassword({ adminId: 7, newPassword: NEW_PW, via: 'invite', actor, revokeSessions: false });
    expect(tx.adminRefreshToken.updateMany).not.toHaveBeenCalled();
  });

  test('a policy rejection stops everything: nothing is hashed or written', async () => {
    const policyImpl = jest.fn(async () => { throw new PasswordPolicyError('BREACHED', 'breached'); });
    const { service, prisma } = await setup({ policyImpl });
    await expect(service.setPassword({ adminId: 7, newPassword: NEW_PW, via: 'change', actor })).rejects.toMatchObject({ code: 'PASSWORD_REJECTED', reason: 'BREACHED' });
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  test('the policy receives the admin\'s email and name so context checks work', async () => {
    const { service, policy } = await setup();
    await service.setPassword({ adminId: 7, newPassword: NEW_PW, via: 'change', actor });
    expect(policy.evaluatePassword).toHaveBeenCalledWith(NEW_PW, { email: 'owner@manzu.ng', name: 'Owner' });
  });

  test('the current password is refused (including a legacy v1 hash)', async () => {
    const bcrypt = require('bcrypt');
    const legacy = await bcrypt.hash('Legacy-Password-Phrase-9', 10);
    const { service, prisma } = await setup({ admin: { password: legacy, passwordHashVersion: 1 } });
    await expect(service.setPassword({ adminId: 7, newPassword: 'Legacy-Password-Phrase-9', via: 'change', actor })).rejects.toMatchObject({ reason: 'REUSED' });
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  test('any of the last five stored hashes is refused', async () => {
    const old = await adminPassword.hashPassword('Old-Password-Phrase-3');
    const { service } = await setup({ history: [{ hash: await adminPassword.hashPassword('Other-Password-Phrase-2'), version: 2 }, { hash: old, version: 2 }] });
    await expect(service.setPassword({ adminId: 7, newPassword: 'Old-Password-Phrase-3', via: 'change', actor })).rejects.toMatchObject({ reason: 'REUSED' });
  });

  test('a breach-service outage flags the account for a re-check', async () => {
    const policyImpl = jest.fn(async () => ({ score: 4, breachChecked: false, needsRecheck: true }));
    const { service, calls } = await setup({ policyImpl });
    const result = await service.setPassword({ adminId: 7, newPassword: NEW_PW, via: 'change', actor });
    expect(result.needsRecheck).toBe(true);
    expect(calls.update[0].data.passwordNeedsRecheck).toBe(true);
  });

  test('an unknown or disabled admin is a plain 404', async () => {
    const disabled = await setup({ admin: { disabledAt: new Date() } });
    await expect(disabled.service.setPassword({ adminId: 7, newPassword: NEW_PW, via: 'change', actor })).rejects.toMatchObject({ status: 404 });
    const missing = await setup();
    missing.prisma.adminUser.findUnique.mockResolvedValueOnce(null);
    await expect(missing.service.setPassword({ adminId: 9, newPassword: NEW_PW, via: 'change', actor })).rejects.toMatchObject({ status: 404 });
  });
});
