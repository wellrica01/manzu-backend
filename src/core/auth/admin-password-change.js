/**
 * ADMIN PASSWORD SET / CHANGE (Doc 3 4.3, A-03a)
 *
 * The single place an admin password is written after account creation. Callers:
 *   - the invitation acceptance flow (A-03c)   via: 'invite'
 *   - change password, a T3 action (A-03d)     via: 'change'
 *   - MFA / account recovery (A-03d)           via: 'reset'
 *
 * Steps: policy (length, context, strength, breach) -> history check (current + last five)
 * -> hash (v2) -> ONE transaction that updates the row, bumps tokenVersion, revokes every
 * live session, records the hash in history (pruned to five) and writes a fail-closed
 * audit event. If the audit write fails the whole change rolls back.
 *
 * It does not start a new session. The caller (route) issues a fresh one for the person
 * who just changed their password, because tokenVersion has moved.
 */

const { PasswordPolicyError } = require('./admin-password-policy');

const HISTORY_DEPTH = 5;

function createAdminPasswordService({ prisma, policy, hasher, record, now = () => new Date(), historyDepth = HISTORY_DEPTH }) {
  async function assertNotReused(newPassword, admin, history) {
    const candidates = [{ hash: admin.password, version: admin.passwordHashVersion }, ...history];
    for (const candidate of candidates) {
      if (await hasher.verifyPassword(newPassword, candidate.hash, candidate.version)) {
        throw new PasswordPolicyError('REUSED', 'You used that password recently. Choose a different one.');
      }
    }
  }

  async function setPassword({ adminId, newPassword, via, actor, revokeSessions = true }) {
    const admin = await prisma.adminUser.findUnique({
      where: { id: adminId },
      select: { id: true, email: true, name: true, password: true, passwordHashVersion: true, disabledAt: true },
    });
    if (!admin || admin.disabledAt) {
      const error = new Error('Admin not found');
      error.status = 404;
      error.code = 'NOT_FOUND';
      throw error;
    }

    const history = await prisma.adminPasswordHistory.findMany({
      where: { adminId },
      orderBy: { createdAt: 'desc' },
      take: historyDepth,
      select: { hash: true, version: true },
    });

    const result = await policy.evaluatePassword(newPassword, { email: admin.email, name: admin.name });
    await assertNotReused(newPassword, admin, history);

    const hash = await hasher.hashPassword(newPassword);
    const stamp = now();

    return prisma.$transaction(async (tx) => {
      const updated = await tx.adminUser.update({
        where: { id: adminId },
        data: {
          password: hash,
          passwordHashVersion: hasher.CURRENT_VERSION,
          passwordChangedAt: stamp,
          passwordNeedsRecheck: result.needsRecheck,
          tokenVersion: { increment: 1 },
        },
        select: { tokenVersion: true },
      });

      if (revokeSessions) {
        await tx.adminRefreshToken.updateMany({ where: { adminId, revokedAt: null }, data: { revokedAt: stamp } });
      }

      await tx.adminPasswordHistory.create({ data: { adminId, hash, version: hasher.CURRENT_VERSION } });
      const stale = await tx.adminPasswordHistory.findMany({
        where: { adminId },
        orderBy: { createdAt: 'desc' },
        skip: historyDepth,
        select: { id: true },
      });
      if (stale.length) await tx.adminPasswordHistory.deleteMany({ where: { id: { in: stale.map((row) => row.id) } } });

      await record(
        tx,
        { action: 'admin.password.changed', entityType: 'AdminUser', entityId: adminId, severity: 'warning', visibility: 'admin', after: { via, revokedSessions: Boolean(revokeSessions) } },
        { actor }
      );

      return { adminId, tokenVersion: updated.tokenVersion, needsRecheck: result.needsRecheck };
    });
  }

  return { setPassword };
}

module.exports = { createAdminPasswordService, HISTORY_DEPTH };
