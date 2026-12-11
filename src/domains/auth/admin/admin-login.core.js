/**
 * ADMIN LOGIN CORE (A-02, MFA in A-03d)
 *
 * Doc 3 4.4. Dependencies are injected so every branch is unit-testable.
 *
 *  1. Two throttle gates before any work: email+IP (5 per 15 min) and email alone (10 per 15 min).
 *  2. One bcrypt compare on every path (real hash, or a dummy for unknown emails): equal time.
 *  3. A disabled or not-yet-activated (INVITED) admin is indistinguishable from a wrong password.
 *  4. A locked admin gets ACCOUNT_LOCKED (the only distinguishable refusal, as Doc 3 specifies).
 *  5. Failures count toward lockout: 5 -> 15 minutes, 10 -> until a SUPER_ADMIN unlocks (alert).
 *  6. A correct password for an admin WITH MFA returns a challenge token and NO session. The
 *     failure counters are deliberately NOT reset here: they reset only after the second factor,
 *     so a stolen password cannot be used to keep clearing the MFA guess counter.
 *  7. completeMfaLogin: challenge + code. Wrong codes count toward the same lockout. A recovery
 *     code is accepted in place of a TOTP code and flags a recovery review. Only a verified code
 *     starts a session and writes the fail-closed ADMIN_LOGIN event (audit failure -> no session).
 *  8. An admin without MFA: signs in as before while MFA is not enforced; once enforced
 *     (ADMIN_MFA_ENFORCED=true) they are refused with MFA_ENROLMENT_REQUIRED.
 *
 * A-03a: legacy password hashes are upgraded to the peppered format on a correct password.
 */

const crypto = require('crypto');

function fail(status, code, message, extra) {
  const error = new Error(message);
  error.status = status;
  error.code = code;
  if (extra && extra.retryAfterMs) error.retryAfterMs = extra.retryAfterMs;
  return error;
}

function createAdminLoginCore({ repository, compare, dummyHash, throttle, lockout, sessionCore, audit, notify = () => {}, upgrade = null, mfa = null }) {
  const hashEmail = (email) => crypto.createHash('sha256').update(email).digest('hex');
  const invalid = () => fail(401, 'INVALID_CREDENTIALS', 'Invalid email or password');

  async function gate(key, max) {
    const result = await throttle.hit({ class: 'login', key, windowMs: 15 * 60 * 1000, max, lockoutMinutes: 15 });
    if (!result.allowed) {
      throw fail(429, 'RATE_LIMITED', 'Too many login attempts. Please try again later.', { retryAfterMs: result.retryAfterMs });
    }
  }

  const resetGates = (keys) => Promise.all(keys.map((key) => Promise.resolve(throttle.reset({ class: 'login', key })).catch(() => {})));

  async function recordFailure(admin) {
    const nextFailures = Number(admin.failedAttempts || 0) + 1;
    const decision = lockout.computeLockout(nextFailures, new Date(), lockout.ADMIN_SCHEDULE);
    try {
      await repository.updateAdmin(admin.id, { failedAttempts: nextFailures, lockedUntil: decision.lockedUntil });
    } catch (err) {
      console.error('Failed to record failed admin login:', { message: err.message });
    }
    if (decision.shouldAlert) {
      try {
        notify({
          action: 'admin.account.locked',
          severity: 'critical',
          entityType: 'AdminUser',
          entityId: admin.id,
          after: { failedAttempts: nextFailures, indefinite: decision.indefinite },
        });
      } catch (_) { /* the rejection must not depend on the alert path */ }
    }
  }

  function assertNotLocked(admin) {
    if (admin && lockout.isLocked(admin.lockedUntil)) {
      const retryAfterMs = new Date(admin.lockedUntil).getTime() - Date.now();
      throw fail(403, 'ACCOUNT_LOCKED', 'Account is locked. Please try again later.', { retryAfterMs: retryAfterMs > 0 && retryAfterMs < 24 * 3600 * 1000 ? retryAfterMs : 0 });
    }
  }

  async function finishSession(admin, meta, method, extraState = {}) {
    try {
      await repository.updateAdmin(admin.id, { failedAttempts: 0, lockedUntil: null, lastLoginAt: new Date(), ...extraState });
    } catch (err) {
      console.error('Failed to update admin login state:', { message: err.message });
    }

    const session = await sessionCore.startSession(admin, meta.deviceInfo, { deviceId: meta.deviceId, ip: meta.ip });
    try {
      await audit(
        { action: 'ADMIN_LOGIN', entityType: 'AdminUser', entityId: admin.id, severity: 'info', visibility: 'admin', after: { ip: meta.ip || null, userAgent: meta.deviceInfo || null, method } },
        { type: 'admin', id: admin.id, label: admin.email, role: admin.role }
      );
    } catch (err) {
      // Fail-closed: no audit trail, no session.
      await Promise.resolve(sessionCore.logout(session.refreshToken)).catch(() => {});
      throw err;
    }
    return session;
  }

  async function loginAdmin({ email, password, meta = {} }) {
    const normalized = String(email || '').trim().toLowerCase();
    const emailHash = hashEmail(normalized);
    const gateKeys = ['admin:' + emailHash + ':' + (meta.ip || 'unknown'), 'admin:' + emailHash];

    await gate(gateKeys[0], 5);
    await gate(gateKeys[1], 10);

    const admin = await repository.findAdminByEmail(normalized);
    const plain = String(password || '');
    const valid = admin
      ? await compare(plain, admin.password, admin.passwordHashVersion)
      : await compare(plain, dummyHash);

    assertNotLocked(admin);

    if (!admin || !valid) {
      if (admin) await recordFailure(admin);
      throw invalid();
    }

    // A disabled admin, or one who has not finished accepting an invitation (state INVITED),
    // is indistinguishable from a wrong password.
    if (admin.disabledAt || !admin.activatedAt) throw invalid();

    const mfaEnrolled = Boolean(admin.mfaEnrolledAt);
    if (mfa && !mfaEnrolled && mfa.enforced()) {
      throw fail(403, 'MFA_ENROLMENT_REQUIRED', 'Two-factor sign-in is required. Ask a SUPER_ADMIN for an enrolment link.');
    }

    // A-03a: a legacy (version 1) hash is verified once, then silently re-hashed.
    // A failure here must never fail a login that has already been authenticated.
    const rehashed = {};
    if (upgrade && upgrade.needs(admin.passwordHashVersion)) {
      try {
        Object.assign(rehashed, await upgrade.rehash(plain));
      } catch (err) {
        console.error('Failed to upgrade admin password hash:', { message: err.message });
      }
    }

    if (mfa && mfaEnrolled) {
      if (Object.keys(rehashed).length) {
        try { await repository.updateAdmin(admin.id, rehashed); } catch (err) { console.error('Failed to save upgraded admin password hash:', { message: err.message }); }
      }
      await resetGates(gateKeys);
      return { mfaRequired: true, challengeToken: mfa.signChallenge({ adminId: admin.id, tokenVersion: admin.tokenVersion }), expiresIn: mfa.challengeTtlSeconds };
    }

    await resetGates(gateKeys);
    const session = await finishSession(admin, meta, 'password', rehashed);
    return { token: session.token, refreshToken: session.refreshToken, admin };
  }

  async function completeMfaLogin({ challengeToken, code, meta = {} }) {
    const claims = mfa.verifyChallenge(challengeToken);
    const gateKeys = ['admin:mfa:' + claims.adminId + ':' + (meta.ip || 'unknown'), 'admin:mfa:' + claims.adminId];
    await gate(gateKeys[0], 5);
    await gate(gateKeys[1], 10);

    const admin = await repository.findAdminById(claims.adminId);
    const stale = !admin || admin.disabledAt || !admin.activatedAt || !admin.mfaEnrolledAt || Number(admin.tokenVersion || 0) !== Number(claims.tv);
    if (stale) throw fail(401, 'MFA_CHALLENGE_INVALID', 'Your sign-in expired. Please start again.');
    assertNotLocked(admin);

    const result = await mfa.verifyCode({ adminId: admin.id, code, actor: { type: 'admin', id: admin.id, label: admin.email, role: admin.role } });
    if (!result.ok) {
      await recordFailure(admin);
      throw fail(401, 'INVALID_MFA_CODE', 'That code is not valid. Check the time on your phone and try again.');
    }

    await resetGates(gateKeys);
    const session = await finishSession(admin, meta, result.method);
    return { token: session.token, refreshToken: session.refreshToken, admin, recoveryReviewRequired: result.method === 'recovery' };
  }

  return { loginAdmin, completeMfaLogin };
}

module.exports = { createAdminLoginCore };
