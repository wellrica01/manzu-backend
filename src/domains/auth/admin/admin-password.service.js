/**
 * ADMIN PASSWORD SERVICE: the one wired instance of the A-03a password service, shared by the
 * invitation flow (via 'invitation') and the self-service change (via 'change').
 */

const prisma = require('../../../core/database/prisma');
const adminPassword = require('../../../core/auth/admin-password');
const passwordPolicy = require('../../../core/auth/admin-password-policy');
const { createAdminPasswordService } = require('../../../core/auth/admin-password-change');
const { record } = require('../../../core/audit/record');

module.exports = createAdminPasswordService({ prisma, policy: passwordPolicy, hasher: adminPassword, record });
