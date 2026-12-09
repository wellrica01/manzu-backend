/**
 * ADMIN LOGIN CORE (A-02)
 *
 * Doc 3 4.4. Dependencies are injected so every branch is unit-testable.
 *
 *  1. Two throttle gates before any work: email+IP (5 per 15 min) and email alone (10 per 15 min).
 *  2. One bcrypt compare on every path (real hash, or a dummy for unknown emails): equal time.
 *  3. A disabled admin is indistinguishable from a wrong password.
 *  4. A locked admin gets ACCOUNT_LOCKED (the only distinguishable refusal, as Doc 3 specifies).
 *  5. Failures count toward lockout: 5 -> 15 minutes, 10 -> until a SUPER_ADMIN unlocks (alert).
 *  6. Success resets counters, stamps lastLoginAt, starts a session and writes a fail-closed
 *     ADMIN_LOGIN audit event; if the audit write fails the session is revoked and login fails.
 *
 * A-03a: legacy password hashes are upgraded to the peppered format on success.
 * MFA (A-03d) will insert a challenge between step 6's checks and the session start.
 */

const crypto = require('crypto');

function fail(status, code, message, extra) {
  const error = new Error(message);
  error.status = status;
  error.code = code;
  if (extra && extra.retryAfterMs) error.retryAfterMs = extra.retryAfterMs;
  return error;
}

function createAdminLoginCore({ repository, compare, dummyHash, throttle, lockout, sessionCore, audit, notify = () => {}, upgrade = null }) {
  const hashEmail = (email) => crypto.createHash('sha256').update(email).digest('hex');
  const invalid = () => fail(401, 'INVALID_CREDENTIALS', 'Invalid email or password');

  async function gate(key, max) {
    const result = await throttle.hit({ class: 'login', key, windowMs: 15 * 60 * 1000, max, lockoutMinutes: 15 });
    if (!result.allowed) {
      throw fail(429, 'RATE_LIMITED', 'Too many login attempts. Please try again later.', { retryAfterMs: result.retryAfterMs });
    }
  }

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

  async function loginAdmin({ email, password, meta = {} }) {
    const normalized = String(email || '').trim().toLowerCase();
    const emailHash = hashEmail(normalized);

    await gate('admin:' + emailHash + ':' + (meta.ip || 'unknown'), 5);
    await gate('admin:' + emailHash, 10);

    const admin = await repository.findAdminByEmail(normalized);
    const plain = String(password || '');
    const valid = admin
      ? await compare(plain, admin.password, admin.passwordHashVersion)
      : await compare(plain, dummyHash);

    if (admin && lockout.isLocked(admin.lockedUntil)) {
      const retryAfterMs = new Date(admin.lockedUntil).getTime() - Date.now();
      throw fail(403, 'ACCOUNT_LOCKED', 'Account is locked. Please try again later.', { retryAfterMs: retryAfterMs > 0 && retryAfterMs < 24 * 3600 * 1000 ? retryAfterMs : 0 });
    }

    if (!admin || !valid) {
      if (admin) await recordFailure(admin);
      throw invalid();
    }

    if (admin.disabledAt) throw invalid();

    const loginState = { failedAttempts: 0, lockedUntil: null, lastLoginAt: new Date() };
    // A-03a: a legacy (version 1) hash is verified once, then silently re-hashed.
    // A failure here must never fail a login that has already been authenticated.
    if (upgrade && upgrade.needs(admin.passwordHashVersion)) {
      try {
        Object.assign(loginState, await upgrade.rehash(plain));
      } catch (err) {
        console.error('Failed to upgrade admin password hash:', { message: err.message });
      }
    }
    try {
      await repository.updateAdmin(admin.id, loginState);
    } catch (err) {
      console.error('Failed to update admin login state:', { message: err.message });
    }
    await Promise.resolve(throttle.reset({ class: 'login', key: 'admin:' + emailHash + ':' + (meta.ip || 'unknown') })).catch(() => {});
    await Promise.resolve(throttle.reset({ class: 'login', key: 'admin:' + emailHash })).catch(() => {});

    const session = await sessionCore.startSession(admin, meta.deviceInfo, { deviceId: meta.deviceId, ip: meta.ip });

    try {
      await audit(
        { action: 'ADMIN_LOGIN', entityType: 'AdminUser', entityId: admin.id, severity: 'info', visibility: 'admin', after: { ip: meta.ip || null, userAgent: meta.deviceInfo || null } },
        { type: 'admin', id: admin.id, label: admin.email, role: admin.role }
      );
    } catch (err) {
      // Fail-closed: no audit trail, no session.
      await Promise.resolve(sessionCore.logout(session.refreshToken)).catch(() => {});
      throw err;
    }

    return { token: session.token, refreshToken: session.refreshToken, admin };
  }

  return { loginAdmin };
}

module.exports = { createAdminLoginCore };