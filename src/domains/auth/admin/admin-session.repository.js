/**
 * ADMIN SESSION REPOSITORY (A-02)
 *
 * Database access for rotating admin refresh tokens (AdminRefreshToken). Mirrors the
 * pharmacy repository's contract so the shared session factory can drive both.
 * Never shares a row with the pharmacy tables.
 */

const prisma = require('../../../core/database/prisma');

async function createRefreshToken({ userId, familyId, tokenHash, expiresAt, deviceInfo, deviceId, ip }) {
  const now = new Date();
  return prisma.adminRefreshToken.create({
    data: {
      adminId: userId,
      familyId,
      tokenHash,
      expiresAt,
      deviceInfo: deviceInfo ? String(deviceInfo).slice(0, 200) : null,
      deviceId: deviceId ? String(deviceId).slice(0, 64) : null,
      lastIp: ip ? String(ip).slice(0, 45) : null,
      familyStartedAt: now,
      lastSeenAt: now,
    },
  });
}

/** Token row plus the admin as it is now (disabled, locked, role), so refresh decides on fresh state. */
async function findRefreshTokenByHash(tokenHash) {
  return prisma.adminRefreshToken.findUnique({
    where: { tokenHash },
    include: { AdminUser: true },
  });
}

/**
 * Atomically retires oldRow and stores its replacement in the same family.
 * The replacement keeps the family's start time, so the absolute lifetime cannot be extended by rotating.
 * Returns false when another request already used or revoked oldRow.
 */
async function rotateRefreshToken(oldRow, { tokenHash, expiresAt, deviceInfo, deviceId, ip }) {
  return prisma.$transaction(async (tx) => {
    const now = new Date();
    const claimed = await tx.adminRefreshToken.updateMany({
      where: { id: oldRow.id, revokedAt: null, rotatedAt: null },
      data: { revokedAt: now, rotatedAt: now },
    });
    if (claimed.count !== 1) return false;
    await tx.adminRefreshToken.create({
      data: {
        adminId: oldRow.adminId,
        familyId: oldRow.familyId,
        tokenHash,
        expiresAt,
        deviceInfo: deviceInfo ? String(deviceInfo).slice(0, 200) : oldRow.deviceInfo || null,
        deviceId: deviceId ? String(deviceId).slice(0, 64) : oldRow.deviceId || null,
        lastIp: ip ? String(ip).slice(0, 45) : oldRow.lastIp || null,
        familyStartedAt: oldRow.familyStartedAt || oldRow.createdAt,
        lastSeenAt: now,
      },
    });
    return true;
  });
}

async function revokeFamily(familyId) {
  return prisma.adminRefreshToken.updateMany({
    where: { familyId, revokedAt: null },
    data: { revokedAt: new Date() },
  });
}

async function revokeAllForUser(adminId) {
  return prisma.adminRefreshToken.updateMany({
    where: { adminId, revokedAt: null },
    data: { revokedAt: new Date() },
  });
}

/** Keeps the newest `keep` live session families for this admin and revokes the rest (oldest first). */
async function revokeExtraFamilies(adminId, keep) {
  const live = await prisma.adminRefreshToken.findMany({
    where: { adminId, revokedAt: null, expiresAt: { gt: new Date() } },
    select: { familyId: true, familyStartedAt: true, createdAt: true },
  });
  const sorted = live
    .map((r) => ({ familyId: r.familyId, started: (r.familyStartedAt || r.createdAt).getTime() }))
    .sort((a, b) => b.started - a.started);
  const doomed = sorted.slice(Math.max(keep, 0)).map((r) => r.familyId);
  if (doomed.length === 0) return 0;
  const res = await prisma.adminRefreshToken.updateMany({
    where: { familyId: { in: doomed }, revokedAt: null },
    data: { revokedAt: new Date() },
  });
  return res.count;
}

/**
 * Records activity for the idle timer. Written at most once a minute per family so
 * the per-request guard does not turn every read into a write.
 */
async function touchSession(familyId) {
  return prisma.$executeRaw`
    UPDATE "AdminRefreshToken"
    SET "lastSeenAt" = NOW()
    WHERE "familyId" = ${familyId}
      AND "revokedAt" IS NULL
      AND ("lastSeenAt" IS NULL OR "lastSeenAt" < NOW() - INTERVAL '60 seconds')
  `;
}

/** The admin's live sessions, newest first: the device list. */
async function listLiveSessions(adminId) {
  return prisma.adminRefreshToken.findMany({
    where: { adminId, revokedAt: null, expiresAt: { gt: new Date() } },
    orderBy: { familyStartedAt: 'desc' },
    select: { familyId: true, deviceId: true, deviceInfo: true, lastIp: true, familyStartedAt: true, lastSeenAt: true, expiresAt: true },
  });
}

/** Housekeeping: drops expired rows and rows revoked more than 7 days ago. */
async function deleteStaleForUser(adminId) {
  const now = new Date();
  const weekAgo = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
  return prisma.adminRefreshToken.deleteMany({
    where: { adminId, OR: [{ expiresAt: { lt: now } }, { revokedAt: { lt: weekAgo } }] },
  });
}

/**
 * Bumps AdminUser.tokenVersion and revokes every family in one transaction, so a disabled
 * admin, a changed role, a password change or an MFA reset ends every live session at once.
 */
async function bumpTokenVersionAndRevoke(adminId) {
  return prisma.$transaction(async (tx) => {
    const updated = await tx.adminUser.update({
      where: { id: adminId },
      data: { tokenVersion: { increment: 1 } },
      select: { tokenVersion: true },
    });
    const revoked = await tx.adminRefreshToken.updateMany({
      where: { adminId, revokedAt: null },
      data: { revokedAt: new Date() },
    });
    return { tokenVersion: updated.tokenVersion, revokedCount: revoked.count };
  });
}

module.exports = {
  createRefreshToken,
  findRefreshTokenByHash,
  rotateRefreshToken,
  revokeFamily,
  revokeAllForUser,
  revokeExtraFamilies,
  touchSession,
  listLiveSessions,
  deleteStaleForUser,
  bumpTokenVersionAndRevoke,
};