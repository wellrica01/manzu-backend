#!/usr/bin/env node

/**
 * A-03c: create a SUPER_ADMIN by invitation. Run from the owner's own terminal against the
 * target database (Doc 3 4.1). No password is typed, read or stored here: the script creates
 * the account in state INVITED and prints a single-use enrolment link (30 minutes).
 *
 *   node scripts/create-super-admin.js                      first SUPER_ADMIN
 *   node scripts/create-super-admin.js --additional         another one; an existing SUPER_ADMIN
 *                                                           types their CURRENT MFA code
 *   node scripts/create-super-admin.js --reissue <email>    new link for an invited, not yet active
 *                                                           SUPER_ADMIN (the old link dies at once)
 *
 * Needs ADMIN_APP_URL (where the admin web app lives), ADMIN_TOKEN_PEPPER and
 * ADMIN_PASSWORD_PEPPER in the environment. Every run writes admin.created (or
 * admin.invitation.reissued) with actor cli:<operating-system user>.
 */

require('dotenv').config();

const os = require('node:os');
const { promptLine, printLinkOnce } = require('./lib/cli-io');
const prisma = require('../src/core/database/prisma');
const bootstrap = require('../src/core/auth/admin-bootstrap');
const tokens = require('../src/core/auth/invitation-token');

async function main() {
  const args = process.argv.slice(2);
  const osUser = os.userInfo().username;
  const actor = bootstrap.cliActor(osUser);
  const additional = args.includes('--additional');
  const reissueIndex = args.indexOf('--reissue');
  const reissueEmail = reissueIndex === -1 ? null : args[reissueIndex + 1];
  if (reissueIndex !== -1 && !reissueEmail) throw new Error('--reissue needs an email address.');
  if (!process.env.ADMIN_APP_URL) throw new Error('ADMIN_APP_URL is not set (for example https://admin.manzu.ng).');

  const plan = await bootstrap.planBootstrap(prisma, { additional, reissueEmail });

  const mfa = require('../src/domains/auth/admin/admin-mfa.service');
  const invitations = require('../src/domains/auth/admin/admin-invitation.service');
  const { BOOTSTRAP_TTL_MS } = require('../src/domains/auth/admin/admin-invitation.core');

  let operator = null;
  if (plan.operatorRequired) {
    const operatorEmail = await promptLine('Existing SUPER_ADMIN email: ');
    const code = await promptLine('Their current MFA code (6 digits, or a recovery code): ');
    operator = await bootstrap.verifyOperator(prisma, { email: operatorEmail, code, mfa, osUser });
    if (!operator) throw new Error('Operator authentication failed (wrong code, or that admin has not enrolled MFA).');
  }

  let result;
  if (plan.mode === 'reissue') {
    result = await invitations.reissueInvitation({ email: plan.email, ttlMs: BOOTSTRAP_TTL_MS, createdBy: operator ? operator.id : null, actor, via: 'cli:reissue' });
  } else {
    const identity = bootstrap.validateIdentity({ name: await promptLine('New admin name: '), email: await promptLine('New admin email: ') });
    result = await invitations.createInvitation({
      name: identity.name,
      email: identity.email,
      roles: [bootstrap.GRANT_ROLE],
      ttlMs: BOOTSTRAP_TTL_MS,
      createdBy: operator ? operator.id : null,
      actor,
      via: additional ? 'cli:additional' : 'cli:bootstrap',
    });
  }

  printLinkOnce({ email: result.email, link: tokens.buildInvitationLink(process.env.ADMIN_APP_URL, result.token), expiresAt: result.expiresAt });
}

main()
  .catch((error) => {
    console.error('create-super-admin failed: ' + error.message);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
