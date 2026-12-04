// tests/audit-fail-closed.test.js
// V7 (Doc 1 F2 / handover section 6): every action in the FAIL_CLOSED set
// must be emitted by a createAuditLog call that has no trailing .catch().
//
// Scope: banking and payouts. Other FAIL_CLOSED emitters are a cross-cutting
// follow-up (see handover section 10 backlog, and V15 for redaction).
//
// Design: source-text analysis, like tests/route-policy.test.js. The service
// files cannot be `require`d under Jest because they pull in ESM-only
// packages and the Prisma client.
//
// Multi-action calls: some createAuditLog calls use a computed action, e.g.
//   action: kind === 'SETUP' ? AUDIT_ACTIONS.BANKING_SETUP : AUDIT_ACTIONS.BANKING_UPDATED
// Both branches may be FAIL_CLOSED. The conservative rule: if ANY action the
// call could emit is in FAIL_CLOSED, the call must be uncaught. This is
// stricter than resolving a single action and safer against the case where a
// future edit adds a FAIL_CLOSED branch to a call that used to be best-effort.

const fs = require('fs');
const path = require('path');
const { FAIL_CLOSED } = require('../src/core/audit/catalogue');

const FILES = [
  'src/domains/pharmacy/banking/pharmacy-banking.service.js',
  'src/domains/pharmacy/payouts/pharmacy-payouts.service.js',
];

// Parse the local AUDIT_ACTIONS alias map at the top of a file.
// Matches lines like:   BANKING_SETUP: 'BANKING_SETUP',
function parseAliasMap(source) {
  const aliases = {};
  const re = /^\s*([A-Z_][A-Z0-9_]*)\s*:\s*'([A-Z_][A-Z0-9_]*)'\s*,?\s*(?:\/\/.*)?$/gm;
  let m;
  while ((m = re.exec(source)) !== null) {
    aliases[m[1]] = m[2];
  }
  return aliases;
}

// Every action string a createAuditLog call may emit. Collects all
// `AUDIT_ACTIONS.X`, `ACTIONS.X`, and `action: 'LITERAL'` tokens in the
// call text, resolves aliases, and returns a deduped array. A single-branch
// call returns one element; a ternary returns two.
function extractActions(callText, aliases) {
  const actions = new Set();

  // Match `AUDIT_ACTIONS.X` or `ACTIONS.X`
  const aliasRe = /\b(?:AUDIT_ACTIONS|ACTIONS)\.([A-Z_][A-Z0-9_]*)/g;
  let m;
  while ((m = aliasRe.exec(callText)) !== null) {
    actions.add(aliases[m[1]] || m[1]);
  }

  // Match a literal `action: 'X'`
  const literalRe = /action\s*:\s*'([A-Z_][A-Z0-9_]*)'/g;
  while ((m = literalRe.exec(callText)) !== null) {
    actions.add(m[1]);
  }

  // Match a bare `action: SOME_ALIAS` (no prefix) that resolves through the map
  const bareRe = /action\s*:\s*([A-Z_][A-Z0-9_]*)/g;
  while ((m = bareRe.exec(callText)) !== null) {
    const name = m[1];
    if (aliases[name]) actions.add(aliases[name]);
  }

  return Array.from(actions);
}

function extractAuditCalls(source) {
  const aliases = parseAliasMap(source);
  const calls = [];

  const re = /createAuditLog\s*\(/g;
  let m;
  while ((m = re.exec(source)) !== null) {
    const openIdx = m.index + m[0].length - 1;
    let depth = 1;
    let i = openIdx + 1;
    while (i < source.length && depth > 0) {
      const ch = source[i];
      if (ch === '(') depth++;
      else if (ch === ')') depth--;
      i++;
    }
    if (depth !== 0) continue;
    const closeIdx = i - 1;
    const callText = source.slice(openIdx, closeIdx + 1);

    const actions = extractActions(callText, aliases);

    // Look past the closing ')' for .catch(.
    const tail = source.slice(closeIdx + 1, closeIdx + 60);
    const hasCatch = /^\s*\.catch\s*\(/.test(tail);

    calls.push({
      startLine: source.slice(0, m.index).split('\n').length,
      actions,
      hasCatch,
    });
  }

  return calls;
}

describe('FAIL_CLOSED audit calls are uncaught (V7)', () => {
  for (const file of FILES) {
    const abs = path.join(__dirname, '..', file);
    const source = fs.readFileSync(abs, 'utf8');
    const calls = extractAuditCalls(source);

    test(`${file} — at least one createAuditLog call was found`, () => {
      expect(calls.length).toBeGreaterThan(0);
    });

    test(`${file} — every createAuditLog call resolves to at least one action`, () => {
      for (const call of calls) {
        expect(call.actions.length).toBeGreaterThan(0);
      }
    });

    // A call is treated as FAIL_CLOSED if ANY of its possible actions is in
    // the set. This is the conservative rule: a computed action (ternary,
    // etc.) that could land on a FAIL_CLOSED event must be uncaught.
    const failClosedCalls = calls.filter((c) =>
      c.actions.some((a) => FAIL_CLOSED.has(a))
    );

    test(`${file} — every FAIL_CLOSED call is emitted uncaught`, () => {
      const violations = failClosedCalls.filter((c) => c.hasCatch);
      if (violations.length > 0) {
        const detail = violations
          .map((c) => `  line ${c.startLine}: actions=${JSON.stringify(c.actions)} — has .catch()`)
          .join('\n');
        throw new Error(
          `FAIL_CLOSED call(s) with .catch() in ${file}:\n${detail}\n\n` +
          `Remove the .catch() from the createAuditLog call, or remove the ` +
          `action(s) from FAIL_CLOSED in src/core/audit/catalogue.js if ` +
          `genuinely best-effort.`
        );
      }
      expect(violations).toEqual([]);
    });

    test(`${file} — emits at least one FAIL_CLOSED action (sanity)`, () => {
      expect(failClosedCalls.length).toBeGreaterThan(0);
    });
  }
});