'use strict';
// tests/redaction-sweep.test.js
// V15: prove the audit row never carries a secret, at every depth, in every
// secret class the mechanism claims to protect, and through the actual write
// path (record.js) that all 69 createAuditLog call sites go through.
//
// This file complements tests/audit-redaction.test.js (which proves specific
// actions and the accountNumber derivation). V15 is the exhaustive sweep:
//   Layer 1: SECRET_KEYS covers every Doc 2 §7 secret class.
//   Layer 2: scrubSecrets drops every class at any depth, in arrays, past the
//            depth-8 truncation guard, and derives accountNumberLast4.
//   Layer 3: record() applies redactFor unconditionally, so the row Prisma
//            receives never contains a raw secret. This is the proof that
//            every writer is covered: they all call record().

process.env.NODE_ENV = 'test';

const { redactFor, scrubSecrets, SECRET_KEYS } = require('../src/core/audit/redact');
const { record, buildRow } = require('../src/core/audit/record');

// The complete class list per Doc 2 §7 and redact.js.
const SECRET_CLASSES = [
  'pin', 'currentPin', 'newPin',
  'password', 'currentPassword', 'newPassword',
  'token', 'accessToken', 'refreshToken', 'idToken', 'jwt',
  'mfaSecret', 'mfaSecretEnc',
  'authorization', 'cookie', 'setCookie',
  'apiKey', 'apiSecret', 'secret',
  'accountNumber',
  'cardNumber', 'cvv',
];

// A unique sentinel per class so we can grep for it after redaction.
const SENTINEL = (k) => `SENTINEL-${k.toUpperCase()}-abcdefghij`;

function fixture() {
  return {
    // flat: one value per class
    ...Object.fromEntries(SECRET_CLASSES.map((k) => [k, SENTINEL(k)])),
    // bystander fields that must survive
    status: 'ACTIVE',
    amount: 50000,
    note: 'public note',
    medicationId: 42,
    // nested
    nested: {
      ...Object.fromEntries(SECRET_CLASSES.map((k) => [k, SENTINEL(k)])),
      inner: { token: SENTINEL('token'), status: 'ok' },
    },
    // array of objects
    items: [
      { medicationId: 1, ...Object.fromEntries(SECRET_CLASSES.map((k) => [k, SENTINEL(k)])) },
      { medicationId: 2 },
    ],
  };
}

describe('V15 Layer 1: SECRET_KEYS covers every Doc 2 §7 secret class', () => {
  for (const k of SECRET_CLASSES) {
    test(`SECRET_KEYS contains '${k}'`, () => {
      expect(SECRET_KEYS.has(k)).toBe(true);
    });
  }
});

describe('V15 Layer 2: scrubSecrets drops every class at any depth', () => {
  test('no sentinel survives at flat, nested, or array depth', () => {
    const out = JSON.stringify(scrubSecrets(fixture(), 0));
    for (const k of SECRET_CLASSES) {
      expect(out).not.toContain(SENTINEL(k));
    }
  });

  test('accountNumber is derived to last-4 at every depth', () => {
    // Use a distinctive last-4 to be sure.
    const input = {
      accountNumber: '0123456789',       // last4 '6789'
      nested: { accountNumber: '9876543210' },   // last4 '3210'
      items: [{ accountNumber: '1111222233' }],  // last4 '2233'
    };
    const out = scrubSecrets(input, 0);
    expect(out.accountNumberLast4).toBe('6789');
    expect(out.nested.accountNumberLast4).toBe('3210');
    expect(out.items[0].accountNumberLast4).toBe('2233');
    expect(out.accountNumber).toBeUndefined();
    expect(out.nested.accountNumber).toBeUndefined();
    expect(out.items[0].accountNumber).toBeUndefined();
  });

  test('bystander fields survive at every depth', () => {
    const out = scrubSecrets(fixture(), 0);
    expect(out.status).toBe('ACTIVE');
    expect(out.amount).toBe(50000);
    expect(out.note).toBe('public note');
    expect(out.medicationId).toBe(42);
    expect(out.nested.inner.status).toBe('ok');
    expect(out.items[0].medicationId).toBe(1);
    expect(out.items[1].medicationId).toBe(2);
  });

  test('depth past 8 is truncated, not traversed', () => {
    // 10 levels of nesting with a secret at the bottom.
    let deep = { pin: '654321' };
    for (let i = 0; i < 10; i++) deep = { wrapper: deep };
    const out = JSON.stringify(scrubSecrets(deep, 0));
    expect(out).toContain('[truncated]');
    expect(out).not.toContain('654321');
  });
});

describe('V15 Layer 3: record() applies redaction to every write', () => {
  // Mock tx: capture exactly what record() sends to Prisma.
  function mockTx() {
    const calls = [];
    return {
      calls,
      auditEvent: {
        create: async ({ data }) => { calls.push(data); return { id: 1 }; },
      },
    };
  }

  test('every secret class is dropped from the persisted after row', async () => {
    const tx = mockTx();
    const after = {
      ...Object.fromEntries(SECRET_CLASSES.map((k) => [k, SENTINEL(k)])),
      // Bystander fields: safe by policy, keep on a real action's allow-list.
      status: 'ok',
      amount: 100,
      note: 'public',
    };
    // Use an action with an explicit allow-list so we exercise the drop path.
    // ORDER_CREATED's allow-list is [status, pharmacyId, totalPrice, itemCount].
    await record(tx, {
      action: 'ORDER_CREATED',
      entityType: 'Order',
      entityId: '1',
      after,
    }, { actor: { type: 'system', id: 'sys' } });
    expect(tx.calls).toHaveLength(1);
    const stored = JSON.stringify(tx.calls[0].after || {});
    for (const k of SECRET_CLASSES) {
      expect(stored).not.toContain(SENTINEL(k));
    }
    // ORDER_CREATED allows 'status'; it should survive
    expect(tx.calls[0].after.status).toBe('ok');
    // ... but 'note' is not on the allow-list, so it's dropped
    expect(tx.calls[0].after.note).toBeUndefined();
    expect(tx.calls[0].after.amount).toBeUndefined();
  });

  test('even an action with no REDACT entry scrubs secrets (safe default)', async () => {
    const tx = mockTx();
    const after = { pin: SENTINEL('pin'), token: SENTINEL('token'), status: 'ok' };
    await record(tx, {
      action: 'NO_REDACT_ENTRY_AT_ALL_V15',
      entityType: 'Something',
      entityId: '1',
      after,
    }, { actor: { type: 'system', id: 'sys' } });
    expect(tx.calls).toHaveLength(1);
    // No REDACT entry -> after is undefined entirely (pickAllowed returns undefined).
    expect(tx.calls[0].after).toBeUndefined();
    const stored = JSON.stringify(tx.calls[0]);
    expect(stored).not.toContain(SENTINEL('pin'));
    expect(stored).not.toContain(SENTINEL('token'));
  });

  test('BANKING_UPDATED with a raw accountNumber persists only last4', async () => {
    const tx = mockTx();
    await record(tx, {
      action: 'BANKING_UPDATED',
      entityType: 'Pharmacy',
      entityId: '1',
      before: { accountNumber: '1234567890' },
      after: { accountNumber: '9876543210', bankCode: '058', accountName: 'A B C' },
    }, { actor: { type: 'system', id: 'sys' } });
    expect(tx.calls).toHaveLength(1);
    const stored = tx.calls[0];
    expect(stored.before).toEqual({ accountNumberLast4: '7890' });
    expect(stored.after).toEqual({
      bankCode: '058',
      accountName: 'A B C',
      accountNumberLast4: '3210',
    });
    const blob = JSON.stringify(stored);
    expect(blob).not.toContain('1234567890');
    expect(blob).not.toContain('9876543210');
  });

  test('nested secrets inside an allow-listed field are still scrubbed', async () => {
    // The allow-list lets through 'value'. If 'value' is an object with a
    // secret inside, SECRET_KEYS must still apply.
    const tx = mockTx();
    await record(tx, {
      action: 'SETTINGS_UPDATED',
      entityType: 'PharmacySetting',
      entityId: '1',
      after: { value: { token: SENTINEL('token'), pin: SENTINEL('pin'), limit: 500 } },
    }, { actor: { type: 'system', id: 'sys' } });
    expect(tx.calls).toHaveLength(1);
    const blob = JSON.stringify(tx.calls[0]);
    expect(blob).not.toContain(SENTINEL('token'));
    expect(blob).not.toContain(SENTINEL('pin'));
    // The non-secret part of the allow-listed field survives.
    expect(tx.calls[0].after.value.limit).toBe(500);
  });
});

describe('V15 Layer 3b: buildRow is itself safe (defence in depth)', () => {
  test('buildRow on a raw payload already has clean before/after', () => {
    const row = buildRow({
      action: 'ORDER_CREATED',
      entityType: 'Order',
      entityId: '1',
      after: {
        ...Object.fromEntries(SECRET_CLASSES.map((k) => [k, SENTINEL(k)])),
        status: 'ok',
      },
    });
    const blob = JSON.stringify(row);
    for (const k of SECRET_CLASSES) {
      expect(blob).not.toContain(SENTINEL(k));
    }
    expect(row.after.status).toBe('ok');
  });
});