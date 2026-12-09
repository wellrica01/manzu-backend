/**
 * ADMIN BOOTSTRAP (A-01)
 *
 * The only code path that creates an admin or grants the first SUPER_ADMIN role
 * without a second person. It is reachable from the command line only; no route
 * imports it. Every call writes fail-closed audit events in the same transaction,
 * attributed to the operating-system user who ran the script.
 *
 * Replaced in A-03 by the invitation flow (enrolment link + TOTP); until then this
 * is the bridge. Password hashing is the peppered v2 format (core/auth/admin-password).
 */

const { record } = require('../audit/record');

const GRANT_ROLE = 'SUPER_ADMIN';
const MIN_PASSWORD_LENGTH = 12;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

class BootstrapError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'BootstrapError';
    this.code = code;
  }
}

function cliActor(osUser) {
  return Object.freeze({
    type: 'system',
    id: null,
    label: 'cli:' + String(osUser || 'unknown'),
    role: 'cli',
  });
}

function validateNewAdmin({ name, email, password }) {
  const cleanName = String(name || '').trim();
  const cleanEmail = String(email || '').trim().toLowerCase();

  if (!cleanName) throw new BootstrapError('INVALID_NAME', 'Admin name is required.');
  if (!EMAIL_RE.test(cleanEmail)) throw new BootstrapError('INVALID_EMAIL', 'A valid admin email address is required.');
  if (typeof password !== 'string' || password.length < MIN_PASSWORD_LENGTH) {
    throw new BootstrapError('WEAK_PASSWORD', 'Admin password must be at least ' + MIN_PASSWORD_LENGTH + ' characters.');
  }
  return { name: cleanName, email: cleanEmail };
}

async function findActiveSuperAdmins(db) {
  return db.adminUser.findMany({
    where: {
      disabledAt: null,
      OR: [
        { role: GRANT_ROLE },
        { AdminRoleGrants: { some: { role: GRANT_ROLE, revokedAt: null } } },
      ],
    },
    select: { id: true, email: true, password: true, passwordHashVersion: true },
  });
}

/**
 * Proves the operator is an existing active SUPER_ADMIN (needed for --additional).
 * Returns the admin row, or null. TOTP is added to this check in A-03.
 */
async function verifyOperator(prisma, { email, password, compare }) {
  const supers = await findActiveSuperAdmins(prisma);
  const wanted = String(email || '').trim().toLowerCase();
  const match = supers.find((a) => String(a.email).toLowerCase() === wanted);
  if (!match) return null;
  const ok = await compare(password, match.password, match.passwordHashVersion);
  return ok ? { id: match.id, email: match.email } : null;
}

async function createSuperAdmin(prisma, { name, email, passwordHash, osUser, additional = false }) {
  const actor = cliActor(osUser);

  return prisma.$transaction(async (tx) => {
    const existing = await findActiveSuperAdmins(tx);
    if (existing.length > 0 && !additional) {
      throw new BootstrapError(
        'SUPER_ADMIN_EXISTS',
        'An active SUPER_ADMIN already exists. Use --additional (operator must authenticate) to add another.'
      );
    }

    const duplicate = await tx.adminUser.findUnique({ where: { email }, select: { id: true } });
    if (duplicate) throw new BootstrapError('EMAIL_TAKEN', 'An admin with that email already exists.');

    const admin = await tx.adminUser.create({
      data: { name, email, password: passwordHash, passwordHashVersion: 2, passwordChangedAt: new Date(), role: GRANT_ROLE },
      select: { id: true, email: true, name: true },
    });

    await tx.adminRoleGrant.create({ data: { adminId: admin.id, role: GRANT_ROLE, grantedBy: null } });

    const via = additional ? 'cli:additional' : 'cli:bootstrap';
    await record(tx, { action: 'admin.created', entityType: 'AdminUser', entityId: admin.id, severity: 'critical', visibility: 'admin', after: { email: admin.email, role: GRANT_ROLE, via } }, { actor });
    await record(tx, { action: 'admin.role.granted', entityType: 'AdminUser', entityId: admin.id, severity: 'critical', visibility: 'admin', after: { role: GRANT_ROLE, via } }, { actor });

    return admin;
  });
}

/** Grants SUPER_ADMIN to an existing legacy SUPER_ADMIN row (Doc 3 3.4.4). */
async function adoptLegacySuperAdmin(prisma, { email, osUser }) {
  const actor = cliActor(osUser);
  const wanted = String(email || '').trim().toLowerCase();

  return prisma.$transaction(async (tx) => {
    const admin = await tx.adminUser.findUnique({
      where: { email: wanted },
      select: { id: true, email: true, role: true, disabledAt: true, AdminRoleGrants: { select: { role: true, revokedAt: true } } },
    });

    if (!admin) throw new BootstrapError('NOT_FOUND', 'No admin with that email.');
    if (admin.disabledAt) throw new BootstrapError('DISABLED', 'That admin is disabled.');
    if (admin.role !== GRANT_ROLE) {
      throw new BootstrapError('NOT_LEGACY_SUPER', 'Only a legacy SUPER_ADMIN row can be adopted. Other roles are granted through approval (A-06).');
    }
    if ((admin.AdminRoleGrants || []).some((g) => g.role === GRANT_ROLE && !g.revokedAt)) {
      throw new BootstrapError('ALREADY_GRANTED', 'That admin already holds an active SUPER_ADMIN grant.');
    }

    await tx.adminRoleGrant.create({ data: { adminId: admin.id, role: GRANT_ROLE, grantedBy: null } });
    await record(tx, { action: 'admin.role.granted', entityType: 'AdminUser', entityId: admin.id, severity: 'critical', visibility: 'admin', after: { role: GRANT_ROLE, via: 'cli:adopt' } }, { actor });

    return { id: admin.id, email: admin.email };
  });
}

module.exports = {
  GRANT_ROLE,
  BootstrapError,
  cliActor,
  validateNewAdmin,
  findActiveSuperAdmins,
  verifyOperator,
  createSuperAdmin,
  adoptLegacySuperAdmin,
};