/**
 * ADMIN MFA CORE (A-03b, Doc 3 4.2 step 3, 4.4 step 5, 4.7)
 *
 * Enrolment, code verification and recovery codes. Nothing here is wired to a route yet:
 * the login challenge, the invitation flow and step-up (A-03c, A-03d) call it.
 *
 *  beginEnrolment      new secret, stored ENCRYPTED and still pending; the secret is returned once
 *  confirmEnrolment    one valid code activates MFA, creates ten recovery codes (returned once).
 *                      An optional onActivated(tx) hook runs in the same transaction (A-03c).
 *  verifyCode          TOTP or recovery code. Never throws for a wrong code: it returns
 *                      { ok:false }, so the caller (login) counts the failure toward lockout
 *  regenerateRecoveryCodes   replaces all codes; the caller makes it a T3 action
 *  getStatus           facts for the UI, no secrets
 *
 * Safety properties (each has a test):
 *  - a TOTP step is claimed with one conditional UPDATE, so two concurrent requests with the
 *    same code cannot both succeed
 *  - a recovery code is consumed with one conditional UPDATE and audited in the same transaction
 *  - the secret is AES-GCM encrypted with the admin id bound in, never logged, never audited
 */

const AUDIENCE_LABEL = 'Manzu Admin';
const CONFIRM_ATTEMPTS = 5;
const CONFIRM_WINDOW_MS = 15 * 60 * 1000;

function fail(status, code, message) {
  const error = new Error(message);
  error.status = status;
  error.code = code;
  return error;
}

function createAdminMfaCore({ prisma, fieldCrypto, totp, recovery, throttle, record, now = () => new Date(), issuer = AUDIENCE_LABEL }) {
  const aadFor = (adminId) => 'AdminUser:' + adminId + ':mfaSecret';

  async function loadAdmin(adminId) {
    const admin = await prisma.adminUser.findUnique({
      where: { id: adminId },
      select: { id: true, email: true, disabledAt: true, mfaSecretEnc: true, mfaEnrolledAt: true, mfaLastStep: true, recoveryReviewPending: true },
    });
    if (!admin || admin.disabledAt) throw fail(404, 'NOT_FOUND', 'Admin not found');
    return admin;
  }

  async function beginEnrolment({ adminId }) {
    const admin = await loadAdmin(adminId);
    if (admin.mfaEnrolledAt) throw fail(409, 'MFA_ALREADY_ENROLLED', 'MFA is already set up. Ask a SUPER_ADMIN to reset it.');

    const secret = totp.generateSecret();
    const result = await prisma.adminUser.updateMany({
      where: { id: adminId, mfaEnrolledAt: null },
      data: { mfaSecretEnc: fieldCrypto.encrypt(secret, aadFor(adminId)), mfaLastStep: null },
    });
    if (result.count !== 1) throw fail(409, 'MFA_ALREADY_ENROLLED', 'MFA is already set up. Ask a SUPER_ADMIN to reset it.');

    return { secret, otpauthUri: totp.buildOtpauthUri({ secret, account: admin.email, issuer }) };
  }

  async function confirmEnrolment({ adminId, code, actor, onActivated }) {
    const gate = await throttle.hit({ class: 'mfa', key: 'enrol:' + adminId, windowMs: CONFIRM_WINDOW_MS, max: CONFIRM_ATTEMPTS, lockoutMinutes: 15 });
    if (!gate.allowed) {
      const error = fail(429, 'RATE_LIMITED', 'Too many attempts. Please try again later.');
      error.retryAfterMs = gate.retryAfterMs;
      throw error;
    }

    const admin = await loadAdmin(adminId);
    if (admin.mfaEnrolledAt) throw fail(409, 'MFA_ALREADY_ENROLLED', 'MFA is already set up.');
    if (!admin.mfaSecretEnc) throw fail(409, 'NO_PENDING_ENROLMENT', 'Start MFA setup first.');

    const secret = fieldCrypto.decrypt(admin.mfaSecretEnc, aadFor(adminId));
    const check = totp.verifyTotp(secret, code, { now: now().getTime(), lastStep: null });
    if (!check.ok) throw fail(401, 'INVALID_MFA_CODE', 'That code is not valid. Check the time on your phone and try again.');

    const codes = recovery.generateRecoveryCodes();
    const stamp = now();

    await prisma.$transaction(async (tx) => {
      const activated = await tx.adminUser.updateMany({
        where: { id: adminId, mfaEnrolledAt: null },
        data: { mfaEnrolledAt: stamp, mfaLastStep: check.step, recoveryReviewPending: false },
      });
      if (activated.count !== 1) throw fail(409, 'MFA_ALREADY_ENROLLED', 'MFA is already set up.');

      await tx.adminRecoveryCode.deleteMany({ where: { adminId } });
      await tx.adminRecoveryCode.createMany({ data: codes.map((value) => ({ adminId, codeHash: recovery.hashRecoveryCode(value) })) });

      await record(
        tx,
        { action: 'admin.mfa.enrolled', entityType: 'AdminUser', entityId: adminId, severity: 'warning', visibility: 'admin', after: { method: 'totp', recoveryCodeCount: codes.length } },
        { actor }
      );

      // A-03c: the invitation flow activates the account in THIS transaction, so recovery
      // codes are only ever shown for an enrolment that fully committed.
      if (typeof onActivated === 'function') await onActivated(tx);
    });

    await Promise.resolve(throttle.reset({ class: 'mfa', key: 'enrol:' + adminId })).catch(() => {});
    return { recoveryCodes: codes };
  }

  /**
   * @returns {Promise<{ok:true, method:'totp'}|{ok:true, method:'recovery', remaining:number, recoveryReviewRequired:true}|{ok:false, reason:string}>}
   */
  async function verifyCode({ adminId, code, actor }) {
    const admin = await prisma.adminUser.findUnique({
      where: { id: adminId },
      select: { id: true, disabledAt: true, mfaSecretEnc: true, mfaEnrolledAt: true, mfaLastStep: true },
    });
    if (!admin || admin.disabledAt || !admin.mfaEnrolledAt || !admin.mfaSecretEnc) return { ok: false, reason: 'NOT_ENROLLED' };

    if (recovery.looksLikeRecoveryCode(code)) return consumeRecoveryCode(adminId, code, actor);

    let secret;
    try {
      secret = fieldCrypto.decrypt(admin.mfaSecretEnc, aadFor(adminId));
    } catch (error) {
      console.error('Admin MFA secret could not be decrypted:', { adminId, code: error && error.code });
      return { ok: false, reason: 'SECRET_UNREADABLE' };
    }

    const check = totp.verifyTotp(secret, code, { now: now().getTime(), lastStep: admin.mfaLastStep });
    if (!check.ok) return { ok: false, reason: check.reason };

    // Claim the step atomically: only one request can move mfaLastStep forward to this value.
    const claimed = await prisma.adminUser.updateMany({
      where: { id: adminId, OR: [{ mfaLastStep: null }, { mfaLastStep: { lt: check.step } }] },
      data: { mfaLastStep: check.step },
    });
    if (claimed.count !== 1) return { ok: false, reason: 'REPLAYED' };
    return { ok: true, method: 'totp' };
  }

  async function consumeRecoveryCode(adminId, code, actor) {
    const codeHash = recovery.hashRecoveryCode(code);
    return prisma.$transaction(async (tx) => {
      const used = await tx.adminRecoveryCode.updateMany({ where: { adminId, codeHash, usedAt: null }, data: { usedAt: now() } });
      if (used.count !== 1) return { ok: false, reason: 'INVALID' };

      await tx.adminUser.update({ where: { id: adminId }, data: { recoveryReviewPending: true } });
      const remaining = await tx.adminRecoveryCode.count({ where: { adminId, usedAt: null } });

      await record(
        tx,
        { action: 'admin.recovery_code.used', entityType: 'AdminUser', entityId: adminId, severity: 'warning', visibility: 'admin', after: { remaining } },
        { actor }
      );
      return { ok: true, method: 'recovery', remaining, recoveryReviewRequired: true };
    });
  }

  async function regenerateRecoveryCodes({ adminId, actor }) {
    const admin = await loadAdmin(adminId);
    if (!admin.mfaEnrolledAt) throw fail(409, 'MFA_NOT_ENROLLED', 'Set up MFA first.');

    const codes = recovery.generateRecoveryCodes();
    await prisma.$transaction(async (tx) => {
      await tx.adminRecoveryCode.deleteMany({ where: { adminId } });
      await tx.adminRecoveryCode.createMany({ data: codes.map((value) => ({ adminId, codeHash: recovery.hashRecoveryCode(value) })) });
      await tx.adminUser.update({ where: { id: adminId }, data: { recoveryReviewPending: false } });
      await record(
        tx,
        { action: 'admin.recovery_codes.regenerated', entityType: 'AdminUser', entityId: adminId, severity: 'warning', visibility: 'admin', after: { count: codes.length } },
        { actor }
      );
    });
    return { recoveryCodes: codes };
  }

  async function getStatus({ adminId }) {
    const admin = await loadAdmin(adminId);
    const remaining = admin.mfaEnrolledAt ? await prisma.adminRecoveryCode.count({ where: { adminId, usedAt: null } }) : 0;
    return { enrolled: Boolean(admin.mfaEnrolledAt), recoveryCodesRemaining: remaining, recoveryReviewPending: Boolean(admin.recoveryReviewPending) };
  }

  return { beginEnrolment, confirmEnrolment, verifyCode, regenerateRecoveryCodes, getStatus };
}

module.exports = { createAdminMfaCore };
