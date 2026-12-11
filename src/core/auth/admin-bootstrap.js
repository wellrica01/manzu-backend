/**
 * ADMIN BOOTSTRAP (A-01, rebuilt in A-03c)
 *
 * Command-line-only helpers. No route imports this file. No password ever passes through
 * it: the first SUPER_ADMIN is created in state INVITED with a 30-minute enrolment link
 * (core/admin-invitation) and sets their own password and TOTP in the browser (Doc 3 4.1).
 *
 *  planBootstrap          decides what a run of create-super-admin may do, or refuses
 *  verifyOperator         --additional: an existing SUPER_ADMIN proves themselves with a
 *                         current MFA code (TOTP or recovery code), typed into the script
 *  assertActiveSuperAdmin owner-recover-super: only an active SUPER_ADMIN may be recovered by script
 *  adoptLegacySuperAdmin  grants SUPER_ADMIN to a legacy SUPER_ADMIN row (one-off, A-01)
 *
 * Audit events for creation are written by the invitation core in the same transaction as
 * the account, attributed to cli:<operating-system user> (cliActor).
 */

const { record } = require('../audit/record');

const GRANT_ROLE = 'SUPER_ADMIN';
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

class BootstrapError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'BootstrapError';
    this.code = code;
  }
}

function cliActor(osUser) {
  return Object.freeze({ type: 'system', id: null, label: 'cli:' + String(osUser || 'unknown'), role: 'cli' });
}

function validateIdentity({ name, email }) {
  const cleanName = String(name || '').trim();
  const cleanEmail = String(email || '').trim().toLowerCase();
  if (!cleanName) throw new BootstrapError('INVALID_NAME', 'Admin name is required.');
  if (!EMAIL_RE.test(cleanEmail)) throw new BootstrapError('INVALID_EMAIL', 'A valid admin email address is required.');
  return { name: cleanName, email: cleanEmail };
}

/** SUPER_ADMINs who have finished onboarding and are not disabled. INVITED accounts do not count. */
async function findActiveSuperAdmins(db) {
  return db.adminUser.findMany({
    where: {
      disabledAt: null,
      activatedAt: { not: null },
      OR: [{ role: GRANT_ROLE }, { AdminRoleGrants: { some: { role: GRANT_ROLE, revokedAt: null } } }],
    },
    select: { id: true, email: true },
  });
}

/** SUPER_ADMIN accounts that were invited but have not completed enrolment. */
async function findPendingSuperAdmins(db) {
  return db.adminUser.findMany({
    where: { disabledAt: null, activatedAt: null, role: GRANT_ROLE },
    select: { id: true, email: true },
  });
}

/**
 * @returns {{ mode: 'create'|'reissue', email?: string, operatorRequired: boolean }}
 */
async function planBootstrap(db, { additional = false, reissueEmail = null } = {}) {
  const active = await findActiveSuperAdmins(db);
  const pending = await findPendingSuperAdmins(db);

  if (reissueEmail) {
    const wanted = String(reissueEmail).trim().toLowerCase();
    const match = pending.find((a) => String(a.email).toLowerCase() === wanted);
    if (!match) throw new BootstrapError('NOT_PENDING', 'No pending SUPER_ADMIN invitation for that email.');
    return { mode: 'reissue', email: match.email, operatorRequired: active.length > 0 };
  }

  if (pending.length > 0) {
    throw new BootstrapError('INVITATION_PENDING', 'A SUPER_ADMIN invitation is already pending for ' + pending[0].email + '. Use --reissue <email> for a new link.');
  }
  if (active.length > 0 && !additional) {
    throw new BootstrapError('SUPER_ADMIN_EXISTS', 'An active SUPER_ADMIN already exists. Use --additional (an existing SUPER_ADMIN must prove themselves with an MFA code).');
  }
  return { mode: 'create', operatorRequired: active.length > 0 };
}

/**
 * Proves the operator is an existing active SUPER_ADMIN by a CURRENT MFA code.
 * Returns { id, email } or null. An admin without MFA cannot be an operator.
 */
async function verifyOperator(db, { email, code, mfa, osUser }) {
  const supers = await findActiveSuperAdmins(db);
  const wanted = String(email || '').trim().toLowerCase();
  const match = supers.find((a) => String(a.email).toLowerCase() === wanted);
  if (!match) return null;
  const result = await mfa.verifyCode({ adminId: match.id, code, actor: cliActor(osUser) });
  return result.ok ? { id: match.id, email: match.email } : null;
}

/**
 * Owner recovery (Doc 3 8.5) is only for SUPER_ADMIN accounts: a lost authenticator on any other
 * role is reset by two SUPER_ADMINs through approval (A-06), never by a shell script.
 */
async function assertActiveSuperAdmin(db, email) {
  const wanted = String(email || '').trim().toLowerCase();
  const supers = await findActiveSuperAdmins(db);
  const match = supers.find((a) => String(a.email).toLowerCase() === wanted);
  if (!match) throw new BootstrapError('NOT_SUPER_ADMIN', 'No active SUPER_ADMIN with that email. Other roles are reset by two SUPER_ADMINs (A-06).');
  return match;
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
  validateIdentity,
  findActiveSuperAdmins,
  findPendingSuperAdmins,
  planBootstrap,
  verifyOperator,
  assertActiveSuperAdmin,
  adoptLegacySuperAdmin,
};
