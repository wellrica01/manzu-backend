#!/usr/bin/env node

/**
 * A-03c: first MFA enrolment link for an EXISTING active admin who has no MFA yet (for example
 * the legacy owner account created before invitations existed). Run from the owner's terminal.
 *
 *   node scripts/owner-enrolment-link.js <email>
 *
 * The link walks the person through a NEW password (policy-checked) and TOTP enrolment, and
 * ends every session they have. It refuses when MFA is already set up: a lost authenticator is
 * an MFA reset, which needs two SUPER_ADMINs or the recovery script (A-03d), not this script.
 */

require('dotenv').config();

const os = require('node:os');
const { promptLine, printLinkOnce } = require('./lib/cli-io');
const prisma = require('../src/core/database/prisma');
const bootstrap = require('../src/core/auth/admin-bootstrap');
const tokens = require('../src/core/auth/invitation-token');

async function main() {
  const email = (process.argv[2] || '').trim().toLowerCase();
  if (!email) throw new Error('Usage: node scripts/owner-enrolment-link.js <email>');
  if (!process.env.ADMIN_APP_URL) throw new Error('ADMIN_APP_URL is not set (for example https://admin.manzu.ng).');

  const confirmation = await promptLine('Type the email again to issue an enrolment link for ' + email + ': ');
  if (confirmation.toLowerCase() !== email) throw new Error('Confirmation did not match. Nothing changed.');

  const invitations = require('../src/domains/auth/admin/admin-invitation.service');
  const result = await invitations.issueEnrolmentLink({ email, actor: bootstrap.cliActor(os.userInfo().username), via: 'cli:enrolment' });
  printLinkOnce({ email: result.email, link: tokens.buildInvitationLink(process.env.ADMIN_APP_URL, result.token), expiresAt: result.expiresAt });
}

main()
  .catch((error) => {
    console.error('owner-enrolment-link failed: ' + error.message);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
