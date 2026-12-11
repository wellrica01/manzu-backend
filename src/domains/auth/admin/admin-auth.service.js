/**
 * ADMIN AUTH SERVICE
 *
 * Wires the admin login core (admin-login.core.js) to the real repository, bcrypt,
 * throttle, lockout schedule, session core and audit. All behaviour lives in the core.
 * Replaces the FND-07b2 inline login that issued 1-day JWT_SECRET tokens with no session.
 */

const adminPassword = require('../../../core/auth/admin-password');
const adminAuthRepository = require('./admin-auth.repository');
const adminSession = require('./admin-session.service');
const throttle = require('../../../core/throttle');
const lockout = require('../../../core/auth/lockout');
const prisma = require('../../../core/database/prisma');
const { record } = require('../../../core/audit/record');
const mfaService = require('./admin-mfa.service');
const challenge = require('./admin-mfa-challenge');
const { createAdminLoginCore } = require('./admin-login.core');

const DUMMY_HASH = adminPassword.DUMMY_HASH_V2;

const core = createAdminLoginCore({
  repository: adminAuthRepository,
  // The unknown-email path gets exactly one bcrypt-12 compare (verifyDummy); a real row dispatches on its stored version.
  compare: (password, hash, version) => (hash === DUMMY_HASH ? adminPassword.verifyDummy(password) : adminPassword.verifyPassword(password, hash, version)),
  dummyHash: DUMMY_HASH,
  throttle,
  lockout,
  upgrade: {
    needs: adminPassword.needsUpgrade,
    rehash: async (password) => ({ password: await adminPassword.hashPassword(password), passwordHashVersion: adminPassword.CURRENT_VERSION }),
  },
  // A-03d: MFA. ADMIN_MFA_ENFORCED=true makes an admin without MFA unable to sign in; leave it off
  // until the owner account has enrolled (scripts/owner-enrolment-link.js), then turn it on.
  mfa: {
    signChallenge: challenge.signChallenge,
    verifyChallenge: challenge.verifyChallenge,
    challengeTtlSeconds: challenge.TTL_SECONDS,
    verifyCode: mfaService.verifyCode,
    enforced: () => String(process.env.ADMIN_MFA_ENFORCED || '').trim().toLowerCase() === 'true',
  },
  sessionCore: adminSession,
  audit: (event, actor) => record(prisma, event, { actor }),
  notify: (event) => require('../../../core/audit/security-event').notify(event),
});

module.exports = {
  loginAdmin: core.loginAdmin,
  completeMfaLogin: core.completeMfaLogin,
};