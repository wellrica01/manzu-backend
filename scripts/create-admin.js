#!/usr/bin/env node

/**
 * A-01 admin bootstrap. Run from the owner's own terminal against the target database.
 *
 *   node scripts/create-admin.js                      first SUPER_ADMIN (refuses if one exists)
 *   node scripts/create-admin.js --additional         another SUPER_ADMIN; an existing one must authenticate
 *   node scripts/create-admin.js --adopt <email>      grant SUPER_ADMIN to an existing legacy SUPER_ADMIN row
 *
 * The password is typed at a hidden prompt. It is never read from the environment or arguments.
 */

require('dotenv').config();

const os = require('node:os');
const readline = require('node:readline/promises');
const { stdin, stdout } = require('node:process');
const adminPassword = require('../src/core/auth/admin-password');
const passwordPolicy = require('../src/core/auth/admin-password-policy');
const prisma = require('../src/core/database/prisma');
const bootstrap = require('../src/core/auth/admin-bootstrap');

async function promptLine(question) {
  const rl = readline.createInterface({ input: stdin, output: stdout });
  try {
    return (await rl.question(question)).trim();
  } finally {
    rl.close();
  }
}

function promptHidden(question) {
  return new Promise((resolve, reject) => {
    if (!stdin.isTTY || typeof stdin.setRawMode !== 'function') {
      reject(new Error('A terminal is required for hidden password input.'));
      return;
    }
    let value = '';
    stdout.write(question);
    stdin.setRawMode(true);
    stdin.resume();

    function restore() {
      stdin.removeListener('data', onData);
      stdin.setRawMode(false);
      stdin.pause();
      stdout.write('\n');
    }

    function onData(chunk) {
      for (const character of chunk.toString('utf8')) {
        if (character === '\u0003') { restore(); reject(new Error('Cancelled.')); return; }
        if (character === '\r' || character === '\n') { restore(); resolve(value); return; }
        if (character === '\u007f' || character === '\b') { value = value.slice(0, -1); continue; }
        if (character >= ' ') value += character;
      }
    }
    stdin.on('data', onData);
  });
}

async function runAdopt(email, osUser) {
  const confirmation = await promptLine('Type the email again to grant SUPER_ADMIN to ' + email + ': ');
  if (confirmation.toLowerCase() !== email.toLowerCase()) throw new Error('Confirmation did not match. Nothing changed.');

  const admin = await bootstrap.adoptLegacySuperAdmin(prisma, { email, osUser });
  console.log('SUPER_ADMIN granted. Admin ID: ' + admin.id + '  Email: ' + admin.email);
}

async function runCreate({ additional, osUser }) {
  if (additional) {
    const operatorEmail = await promptLine('Existing SUPER_ADMIN email: ');
    const operatorPassword = await promptHidden('Existing SUPER_ADMIN password: ');
    const operator = await bootstrap.verifyOperator(prisma, {
      email: operatorEmail,
      password: operatorPassword,
      compare: adminPassword.verifyPassword,
    });
    if (!operator) throw new Error('Operator authentication failed.');
  }

  const name = await promptLine('New admin name: ');
  const email = await promptLine('New admin email: ');
  const password = await promptHidden('New admin password (hidden, 12+ characters): ');
  const confirmation = await promptHidden('Confirm password: ');
  if (password !== confirmation) throw new Error('Passwords do not match.');

  const valid = bootstrap.validateNewAdmin({ name, email, password });
  try {
    await passwordPolicy.evaluatePassword(password, { email: valid.email, name: valid.name });
  } catch (error) {
    if (error && error.code === 'PASSWORD_REJECTED') throw new Error(error.message);
    throw error;
  }
  const passwordHash = await adminPassword.hashPassword(password);

  const admin = await bootstrap.createSuperAdmin(prisma, {
    name: valid.name,
    email: valid.email,
    passwordHash,
    osUser,
    additional,
  });
  console.log('SUPER_ADMIN created. Admin ID: ' + admin.id + '  Email: ' + admin.email);
}

async function main() {
  const args = process.argv.slice(2);
  const osUser = os.userInfo().username;
  const adoptIndex = args.indexOf('--adopt');

  if (adoptIndex !== -1) {
    const email = args[adoptIndex + 1];
    if (!email) throw new Error('--adopt needs an email address.');
    await runAdopt(email, osUser);
    return;
  }

  await runCreate({ additional: args.includes('--additional'), osUser });
}

main()
  .catch((error) => {
    console.error('Admin bootstrap failed: ' + error.message);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });