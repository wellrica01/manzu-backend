/**
 * ADMIN MFA SERVICE: wires admin-mfa.core.js to the real database, field encryption, TOTP,
 * recovery codes, throttle and audit. All behaviour lives in the core.
 */

const prisma = require('../../../core/database/prisma');
const fieldCrypto = require('../../../core/crypto/field-crypto');
const totp = require('../../../core/auth/totp');
const recovery = require('../../../core/auth/recovery-codes');
const throttle = require('../../../core/throttle');
const { record } = require('../../../core/audit/record');
const { createAdminMfaCore } = require('./admin-mfa.core');

module.exports = createAdminMfaCore({ prisma, fieldCrypto, totp, recovery, throttle, record });
