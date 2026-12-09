/**
 * ADMIN AUTH SERVICE
 *
 * Wires the admin login core (admin-login.core.js) to the real repository, bcrypt,
 * throttle, lockout schedule, session core and audit. All behaviour lives in the core.
 * Replaces the FND-07b2 inline login that issued 1-day JWT_SECRET tokens with no session.
 */

const bcrypt = require('bcrypt');
const adminAuthRepository = require('./admin-auth.repository');
const adminSession = require('./admin-session.service');
const throttle = require('../../../core/throttle');
const lockout = require('../../../core/auth/lockout');
const prisma = require('../../../core/database/prisma');
const { record } = require('../../../core/audit/record');
const { createAdminLoginCore } = require('./admin-login.core');

const DUMMY_HASH = bcrypt.hashSync('dummy-password-never-used', 12);

const core = createAdminLoginCore({
  repository: adminAuthRepository,
  compare: bcrypt.compare,
  dummyHash: DUMMY_HASH,
  throttle,
  lockout,
  sessionCore: adminSession,
  audit: (event, actor) => record(prisma, event, { actor }),
  notify: (event) => require('../../../core/audit/security-event').notify(event),
});

module.exports = {
  loginAdmin: core.loginAdmin,
};