/** ADMIN STEP-UP SERVICE: wires admin-stepup.core.js to the real MFA core, throttle, audit and database. */

const prisma = require('../../../core/database/prisma');
const throttle = require('../../../core/throttle');
const { record } = require('../../../core/audit/record');
const mfa = require('./admin-mfa.service');
const { createAdminStepUpCore } = require('./admin-stepup.core');

module.exports = createAdminStepUpCore({ mfa, throttle, record, db: prisma });
