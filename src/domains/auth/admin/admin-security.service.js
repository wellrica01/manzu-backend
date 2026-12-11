/** ADMIN SECURITY SERVICE: read-only facts for the signed-in admin's own security page. No secrets. */

const prisma = require('../../../core/database/prisma');
const mfa = require('./admin-mfa.service');

async function getSecurity(adminId) {
  const status = await mfa.getStatus({ adminId });
  const admin = await prisma.adminUser.findUnique({ where: { id: adminId }, select: { passwordChangedAt: true } });
  return {
    mfa: { enrolled: status.enrolled, recoveryCodesRemaining: status.recoveryCodesRemaining },
    recoveryReviewPending: status.recoveryReviewPending,
    passwordChangedAt: (admin && admin.passwordChangedAt) || null,
    mfaEnforced: String(process.env.ADMIN_MFA_ENFORCED || '').trim().toLowerCase() === 'true',
  };
}

module.exports = { getSecurity };
