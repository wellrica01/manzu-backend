/**
 * ADMIN INVITATION SERVICE: wires admin-invitation.core.js to the real database, password
 * service (A-03a), MFA core (A-03b), tokens, roles and audit. All behaviour is in the core.
 */

const prisma = require('../../../core/database/prisma');
const adminPassword = require('../../../core/auth/admin-password');
const tokens = require('../../../core/auth/invitation-token');
const roles = require('../../../core/authz/admin-roles');
const { record } = require('../../../core/audit/record');
const mfa = require('./admin-mfa.service');
const passwordService = require('./admin-password.service');
const { createAdminInvitationCore } = require('./admin-invitation.core');

module.exports = createAdminInvitationCore({ prisma, passwordService, mfa, tokens, hasher: adminPassword, roles, record });
