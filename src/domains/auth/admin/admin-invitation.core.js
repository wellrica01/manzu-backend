/**
 * ADMIN INVITATION CORE (A-03c, Doc 3 4.1, 4.2, 4.8)
 *
 * The only way an admin account comes into existence, and the only way an existing admin
 * without MFA gets a first enrolment link. Nothing here is reachable without either the
 * command line (create-super-admin, owner-enrolment-link) or, from A-06, an approved
 * admin.create request.
 *
 *  createInvitation      new account in state INVITED + single-use token. No grant is active.
 *  reissueInvitation     INVITED account: the old token dies at once, a new one is issued.
 *  issueEnrolmentLink    ACTIVE account that has no MFA yet (the legacy owner account).
 *  resetMfaAndIssueLink  ACTIVE account that lost its authenticator: destroys MFA, ends sessions, new link.
 *  inspect               what the link is for and which step comes next (no secrets).
 *  setPassword           step 1: policy-checked password (A-03a). Repeatable until step 3.
 *  beginMfa              step 2: TOTP secret + otpauth URI (A-03b), returned once.
 *  complete              step 3: one valid code. In ONE transaction: MFA activated, recovery
 *                        codes created, invitation consumed, account ACTIVE, grants created.
 *
 * Every refusal of a link (unknown, malformed, used, revoked, expired, account disabled or
 * already active) is the same INVITATION_INVALID, so a link gives no information about why.
 */

const crypto = require('crypto');

const INVITE_TTL_MS = 24 * 60 * 60 * 1000;
const BOOTSTRAP_TTL_MS = 30 * 60 * 1000;
const ENROL_TTL_MS = 30 * 60 * 1000;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function fail(status, code, message, extra) {
  const error = new Error(message);
  error.status = status;
  error.code = code;
  if (extra) Object.assign(error, extra);
  return error;
}

const invalidLink = () => fail(400, 'INVITATION_INVALID', 'This link is invalid or has expired. Ask a SUPER_ADMIN for a new one.');

function createAdminInvitationCore({ prisma, passwordService, mfa, tokens, hasher, roles, record, now = () => new Date() }) {
  const inviteeActor = (admin) => ({ type: 'admin', id: admin.id, label: admin.email, role: 'invitee' });
  const invitationActor = (invitation) => ({ type: 'system', id: null, label: 'invitation:' + invitation.id, role: 'invitation' });

  async function revokeLive(tx, adminId, stamp) {
    await tx.adminInvitation.updateMany({ where: { adminId, usedAt: null, revokedAt: null }, data: { revokedAt: stamp } });
  }

  async function issue(tx, { adminId, purpose, roleList, ttlMs, createdBy, actor, stamp }) {
    const token = tokens.generateToken();
    const expiresAt = new Date(stamp.getTime() + ttlMs);
    await tx.adminInvitation.create({
      data: { adminId, tokenHash: tokens.hashToken(token), purpose, roles: roleList, expiresAt, createdBy: createdBy === undefined ? null : createdBy, createdByLabel: String((actor && actor.label) || 'unknown').slice(0, 120) },
    });
    return { token, expiresAt };
  }

  async function createInvitation({ name, email, roles: requestedRoles, ttlMs = INVITE_TTL_MS, createdBy = null, actor, via = 'invitation' }) {
    const cleanName = String(name || '').trim();
    const cleanEmail = String(email || '').trim().toLowerCase();
    if (!cleanName || cleanName.length > 120) throw fail(400, 'VALIDATION_ERROR', 'A name of up to 120 characters is required.');
    if (!EMAIL_RE.test(cleanEmail)) throw fail(400, 'VALIDATION_ERROR', 'A valid email address is required.');
    const roleList = roles.validateRoleSet(requestedRoles);

    // Placeholder password: random, never shown to anyone. The invitee replaces it in step 1.
    const unusable = await hasher.hashPassword(crypto.randomBytes(32).toString('hex'));
    const stamp = now();

    return prisma.$transaction(async (tx) => {
      const existing = await tx.adminUser.findUnique({ where: { email: cleanEmail }, select: { id: true } });
      if (existing) throw fail(409, 'CONFLICT', 'An admin with that email already exists.');

      const admin = await tx.adminUser.create({
        data: { name: cleanName, email: cleanEmail, password: unusable, passwordHashVersion: hasher.CURRENT_VERSION, role: roles.legacyRoleFor(roleList) },
        select: { id: true, email: true },
      });
      const { token, expiresAt } = await issue(tx, { adminId: admin.id, purpose: 'INVITE', roleList, ttlMs, createdBy, actor, stamp });

      await record(
        tx,
        { action: 'admin.created', entityType: 'AdminUser', entityId: admin.id, severity: 'critical', visibility: 'admin', after: { email: admin.email, role: roleList.join(','), state: 'INVITED', via } },
        { actor }
      );
      return { adminId: admin.id, email: admin.email, token, expiresAt };
    });
  }

  async function reissueInvitation({ email, ttlMs = INVITE_TTL_MS, createdBy = null, actor, via = 'invitation' }) {
    const cleanEmail = String(email || '').trim().toLowerCase();
    const stamp = now();

    return prisma.$transaction(async (tx) => {
      const admin = await tx.adminUser.findUnique({ where: { email: cleanEmail }, select: { id: true, email: true, disabledAt: true, activatedAt: true } });
      if (!admin || admin.disabledAt) throw fail(404, 'NOT_FOUND', 'No pending invitation for that email.');
      if (admin.activatedAt) throw fail(409, 'CONFLICT', 'That account is already active. Nothing to reissue.');

      const previous = await tx.adminInvitation.findFirst({ where: { adminId: admin.id, purpose: 'INVITE' }, orderBy: { createdAt: 'desc' }, select: { roles: true } });
      if (!previous) throw fail(404, 'NOT_FOUND', 'No pending invitation for that email.');

      await revokeLive(tx, admin.id, stamp);
      const { token, expiresAt } = await issue(tx, { adminId: admin.id, purpose: 'INVITE', roleList: previous.roles, ttlMs, createdBy, actor, stamp });
      await record(
        tx,
        { action: 'admin.invitation.reissued', entityType: 'AdminUser', entityId: admin.id, severity: 'warning', visibility: 'admin', after: { via, expiresAt: expiresAt.toISOString() } },
        { actor }
      );
      return { adminId: admin.id, email: admin.email, token, expiresAt };
    });
  }

  async function issueEnrolmentLink({ email, ttlMs = ENROL_TTL_MS, createdBy = null, actor, via = 'cli:enrolment' }) {
    const cleanEmail = String(email || '').trim().toLowerCase();
    const stamp = now();

    return prisma.$transaction(async (tx) => {
      const admin = await tx.adminUser.findUnique({ where: { email: cleanEmail }, select: { id: true, email: true, disabledAt: true, activatedAt: true, mfaEnrolledAt: true } });
      if (!admin || admin.disabledAt) throw fail(404, 'NOT_FOUND', 'No active admin with that email.');
      if (!admin.activatedAt) throw fail(409, 'CONFLICT', 'That account has not accepted its invitation yet. Reissue the invitation instead.');
      if (admin.mfaEnrolledAt) throw fail(409, 'MFA_ALREADY_ENROLLED', 'MFA is already set up. An MFA reset needs two SUPER_ADMINs (A-03d).');

      await revokeLive(tx, admin.id, stamp);
      const { token, expiresAt } = await issue(tx, { adminId: admin.id, purpose: 'ENROL', roleList: [], ttlMs, createdBy, actor, stamp });
      await record(
        tx,
        { action: 'admin.enrolment_link.issued', entityType: 'AdminUser', entityId: admin.id, severity: 'critical', visibility: 'admin', after: { via, expiresAt: expiresAt.toISOString() } },
        { actor }
      );
      return { adminId: admin.id, email: admin.email, token, expiresAt };
    });
  }

  /**
   * MFA reset (Doc 3 4.7, 8.2): the account keeps its password and grants, but its authenticator
   * secret and recovery codes are destroyed, every session ends, and a one-time enrolment link
   * (the same flow as issueEnrolmentLink) is issued. ONE transaction: if the audit write fails,
   * nothing changes. Used today by the owner's script (owner-recover-super.js); the two-person
   * approval path for other admins arrives with the approval system (A-06).
   */
  async function resetMfaAndIssueLink({ email, ttlMs = ENROL_TTL_MS, createdBy = null, actor, via = 'cli:recover' }) {
    const cleanEmail = String(email || '').trim().toLowerCase();
    const stamp = now();

    return prisma.$transaction(async (tx) => {
      const admin = await tx.adminUser.findUnique({ where: { email: cleanEmail }, select: { id: true, email: true, disabledAt: true, activatedAt: true, mfaEnrolledAt: true } });
      if (!admin || admin.disabledAt) throw fail(404, 'NOT_FOUND', 'No active admin with that email.');
      if (!admin.activatedAt) throw fail(409, 'CONFLICT', 'That account has not accepted its invitation yet. Reissue the invitation instead.');

      await tx.adminUser.update({
        where: { id: admin.id },
        data: { mfaSecretEnc: null, mfaEnrolledAt: null, mfaLastStep: null, recoveryReviewPending: false, tokenVersion: { increment: 1 } },
      });
      await tx.adminRecoveryCode.deleteMany({ where: { adminId: admin.id } });
      await tx.adminRefreshToken.updateMany({ where: { adminId: admin.id, revokedAt: null }, data: { revokedAt: stamp } });

      await revokeLive(tx, admin.id, stamp);
      const { token, expiresAt } = await issue(tx, { adminId: admin.id, purpose: 'ENROL', roleList: [], ttlMs, createdBy, actor, stamp });
      await record(
        tx,
        { action: 'auth.mfa.reset', entityType: 'AdminUser', entityId: admin.id, severity: 'critical', visibility: 'admin', after: { via, hadMfa: Boolean(admin.mfaEnrolledAt), expiresAt: expiresAt.toISOString() } },
        { actor }
      );
      return { adminId: admin.id, email: admin.email, token, expiresAt };
    });
  }

  /** Looks the link up and checks everything that can make it unusable. One generic refusal. */
  async function resolve(token) {
    const tokenHash = tokens.hashToken(token);
    if (!tokenHash) throw invalidLink();

    const invitation = await prisma.adminInvitation.findUnique({ where: { tokenHash } });
    if (!invitation || invitation.usedAt || invitation.revokedAt || new Date(invitation.expiresAt).getTime() <= now().getTime()) throw invalidLink();

    const admin = await prisma.adminUser.findUnique({
      where: { id: invitation.adminId },
      select: { id: true, email: true, name: true, disabledAt: true, activatedAt: true, mfaEnrolledAt: true },
    });
    if (!admin || admin.disabledAt) throw invalidLink();
    if (invitation.purpose === 'INVITE' && admin.activatedAt) throw invalidLink();
    if (invitation.purpose === 'ENROL' && (!admin.activatedAt || admin.mfaEnrolledAt)) throw invalidLink();

    return { invitation, admin };
  }

  async function inspect({ token }) {
    const { invitation, admin } = await resolve(token);
    return { email: admin.email, name: admin.name, purpose: invitation.purpose, expiresAt: invitation.expiresAt, step: invitation.passwordSetAt ? 'MFA' : 'PASSWORD' };
  }

  async function setPassword({ token, password }) {
    const { invitation, admin } = await resolve(token);
    await passwordService.setPassword({
      adminId: admin.id,
      newPassword: password,
      via: 'invitation',
      actor: inviteeActor(admin),
      // A first password for a new account has no sessions to kill; an existing account's must die.
      revokeSessions: invitation.purpose === 'ENROL',
    });
    await prisma.adminInvitation.updateMany({ where: { id: invitation.id, usedAt: null, revokedAt: null }, data: { passwordSetAt: now() } });
    return { step: 'MFA' };
  }

  async function beginMfa({ token }) {
    const { invitation, admin } = await resolve(token);
    if (!invitation.passwordSetAt) throw fail(409, 'PASSWORD_REQUIRED', 'Set your password first.');
    return mfa.beginEnrolment({ adminId: admin.id });
  }

  async function complete({ token, code }) {
    const { invitation, admin } = await resolve(token);
    if (!invitation.passwordSetAt) throw fail(409, 'PASSWORD_REQUIRED', 'Set your password first.');

    const stamp = now();
    const result = await mfa.confirmEnrolment({
      adminId: admin.id,
      code,
      actor: inviteeActor(admin),
      onActivated: async (tx) => {
        const used = await tx.adminInvitation.updateMany({ where: { id: invitation.id, usedAt: null, revokedAt: null }, data: { usedAt: stamp } });
        if (used.count !== 1) throw invalidLink();

        if (invitation.purpose !== 'INVITE') return;

        const activated = await tx.adminUser.updateMany({ where: { id: admin.id, activatedAt: null, disabledAt: null }, data: { activatedAt: stamp } });
        if (activated.count !== 1) throw invalidLink();

        for (const role of invitation.roles) {
          await tx.adminRoleGrant.create({ data: { adminId: admin.id, role, grantedBy: invitation.createdBy } });
          await record(tx, { action: 'admin.role.granted', entityType: 'AdminUser', entityId: admin.id, severity: 'critical', visibility: 'admin', after: { role, via: 'invitation' } }, { actor: invitationActor(invitation) });
        }
        await record(
          tx,
          { action: 'admin.activated', entityType: 'AdminUser', entityId: admin.id, severity: 'critical', visibility: 'admin', after: { via: 'invitation', roles: invitation.roles.join(',') } },
          { actor: inviteeActor(admin) }
        );
      },
    });
    return { recoveryCodes: result.recoveryCodes, next: 'LOGIN' };
  }

  return { createInvitation, reissueInvitation, issueEnrolmentLink, resetMfaAndIssueLink, inspect, setPassword, beginMfa, complete };
}

module.exports = { createAdminInvitationCore, INVITE_TTL_MS, BOOTSTRAP_TTL_MS, ENROL_TTL_MS };
