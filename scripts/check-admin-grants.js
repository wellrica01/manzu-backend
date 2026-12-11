#!/usr/bin/env node

/**
 * A-01: every active admin must hold at least one active grant.
 *
 * An admin who can sign in but holds no grant is a broken state (Doc 3 3.4.6).
 * This is a preflight, not a CI test: today every legacy admin is ungranted by
 * design (Doc 3 3.4.4), so a red CI test would fail on day one. Run it against the
 * real database before enforcement is switched on for the admin group.
 *
 *   node scripts/check-admin-grants.js        exit 0 = clean, exit 1 = ungranted admins
 *
 * "Active" is disabledAt IS NULL and activatedAt set (INVITED accounts are skipped).
 */

function findAdminsWithoutGrants(admins) {
  return (admins || []).filter((admin) => {
    if (admin.disabledAt) return false;
    // INVITED accounts (A-03c) cannot sign in and receive their grants at activation.
    if (admin.activatedAt === null) return false;
    const grants = admin.AdminRoleGrants || [];
    return !grants.some((grant) => !grant.revokedAt);
  });
}

async function main() {
  require('dotenv').config();
  const prisma = require('../src/core/database/prisma');

  try {
    const admins = await prisma.adminUser.findMany({
      select: {
        id: true,
        email: true,
        role: true,
        disabledAt: true,
        activatedAt: true,
        AdminRoleGrants: { select: { role: true, revokedAt: true } },
      },
    });

    const ungranted = findAdminsWithoutGrants(admins);

    if (ungranted.length === 0) {
      console.log('OK: every active admin holds at least one active grant (' + admins.length + ' admin rows checked).');
      return;
    }

    console.log('UNGRANTED ACTIVE ADMINS (' + ungranted.length + '):');
    for (const admin of ungranted) {
      console.log('  id=' + admin.id + '  ' + admin.email + '  legacyRole=' + admin.role);
    }
    process.exitCode = 1;
  } finally {
    await prisma.$disconnect();
  }
}

if (require.main === module) {
  main().catch((error) => {
    console.error('Grant check failed: ' + error.message);
    process.exitCode = 1;
  });
}

module.exports = { findAdminsWithoutGrants };