// Small terminal helpers shared by the owner-run admin scripts.

const readline = require('node:readline/promises');
const { stdin, stdout } = require('node:process');

async function promptLine(question) {
  const rl = readline.createInterface({ input: stdin, output: stdout });
  try {
    return (await rl.question(question)).trim();
  } finally {
    rl.close();
  }
}

function printLinkOnce({ email, link, expiresAt }) {
  const minutes = Math.max(1, Math.round((new Date(expiresAt).getTime() - Date.now()) / 60000));
  console.log('');
  console.log('Enrolment link for ' + email + ' (valid for about ' + (minutes >= 90 ? Math.round(minutes / 60) + ' hours' : minutes + ' minutes') + ', single use):');
  console.log('');
  console.log('  ' + link);
  console.log('');
  console.log('This is the only time the link is shown. It is not stored; only its hash is.');
  console.log('Open it yourself, set a password, scan the TOTP secret, and keep the ten recovery codes.');
}

module.exports = { promptLine, printLinkOnce };
