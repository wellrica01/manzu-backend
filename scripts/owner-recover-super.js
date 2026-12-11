#!/usr/bin/env node

/**
 * A-03d: owner recovery for a SUPER_ADMIN who lost their authenticator and has no recovery
 * codes left (Doc 3 4.7, 8.5). No HTTP route can do this, by design. Run it from a shell that
 * holds the production database role, IN FRONT OF A SECOND PERSON, and record it in the incident log.
 *
 *   node scripts/owner-recover-super.js <email>
 *
 * In ONE transaction it destroys the old TOTP secret and recovery codes, bumps tokenVersion and
 * revokes every session (so any attacker session dies too), and issues a new 30-minute enrolment
 * link. It writes auth.mfa.reset (critical) with actor cli:<operating-system user>. The person
 * then sets a NEW password and enrols a new authenticator through the link.
 *
 * Only an active SUPER_ADMIN can be recovered this way. Any other role is reset by two
 * SUPER_ADMINs through approval (A-06).
 */

require('dotenv').config();

const os = require('node:os');
const { promptLine, printLinkOnce } = require('./lib/cli-io');
const prisma = require('../src/core/database/prisma');
const bootstrap = require('../src/core/auth/admin-bootstrap');
const tokens = require('../src/core/auth/invitation-token');

async function main() {
  const email = (process.argv[2] || '').trim().toLowerCase();
  if (!email) throw new Error('Usage: node scripts/owner-recover-super.js <email>');
  if (!process.env.ADMIN_APP_URL) throw new Error('ADMIN_APP_URL is not set (for example https://admin.manzu.ng).');

  const target = await bootstrap.assertActiveSuperAdmin(prisma, email);

  console.log('This will END ALL SESSIONS for ' + target.email + ', destroy their authenticator and recovery codes,');
  console.log('and issue a new enrolment link. Confirm the person out of band (call or in person) first.');
  const witness = await promptLine('Name of the second person present: ');
  if (witness.length < 2) throw new Error('A second person must be present. Nothing changed.');
  const confirmation = await promptLine('Type the email again to reset MFA for ' + target.email + ': ');
  if (confirmation.toLowerCase() !== target.email.toLowerCase()) throw new Error('Confirmation did not match. Nothing changed.');

  const invitations = require('../src/domains/auth/admin/admin-invitation.service');
  const result = await invitations.resetMfaAndIssueLink({ email: target.email, actor: bootstrap.cliActor(os.userInfo().username), via: 'cli:recover' });
  printLinkOnce({ email: result.email, link: tokens.buildInvitationLink(process.env.ADMIN_APP_URL, result.token), expiresAt: result.expiresAt });
  console.log('Record in the incident log: who ran this, who witnessed it (' + witness + '), when, and why.');
}

main()
  .catch((error) => {
    console.error('owner-recover-super failed: ' + error.message);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
