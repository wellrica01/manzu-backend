/**
 * ADMIN SESSION SERVICE (A-02)
 *
 * The production instance of the admin session core: real repository, the admin signing
 * secret (JWT_SECRET_ADMIN, falling back to JWT_SECRET until the Phase 2 deploy), and the
 * security notifier. All behaviour lives in admin-session.core.js.
 */

const repository = require('./admin-session.repository');
const { getSecretFor } = require('../../../utils/env-validator');
const { createAdminSessionCore } = require('./admin-session.core');

function notify(event) {
  require('../../../core/audit/security-event').notify(event);
}

module.exports = createAdminSessionCore({
  repository,
  getSecret: () => getSecretFor('admin'),
  notify,
});