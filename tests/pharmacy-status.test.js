// tests/pharmacy-status.test.js
// V9 (Doc 2 section 6.1): pharmacy status gate.
//   CLOSED    -> every method denied with PHARMACY_CLOSED
//   SUSPENDED -> GET/HEAD/OPTIONS allowed, everything else PHARMACY_SUSPENDED
//   PENDING / VERIFIED -> no status block
// And login refuses CLOSED after bcrypt (not before), so the refusal is not
// an enumeration oracle.

const fs = require('fs');
const path = require('path');
const { pharmacyStatusDenial } = require('../src/middleware/pharmacy-status');

describe('pharmacyStatusDenial (V9 helper)', () => {
  test('CLOSED denies GET with PHARMACY_CLOSED', () => {
    const r = pharmacyStatusDenial({ pharmacy_status: 'CLOSED', pharmacy_is_active: false }, 'GET');
    expect(r).toMatchObject({ deny: true, code: 'PHARMACY_CLOSED' });
  });

  test('CLOSED denies POST with PHARMACY_CLOSED', () => {
    const r = pharmacyStatusDenial({ pharmacy_status: 'CLOSED', pharmacy_is_active: false }, 'POST');
    expect(r).toMatchObject({ deny: true, code: 'PHARMACY_CLOSED' });
  });

  test('CLOSED denies even when isActive is true (status wins)', () => {
    const r = pharmacyStatusDenial({ pharmacy_status: 'CLOSED', pharmacy_is_active: true }, 'GET');
    expect(r).toMatchObject({ deny: true, code: 'PHARMACY_CLOSED' });
  });

  test('SUSPENDED (isActive false) allows GET', () => {
    const r = pharmacyStatusDenial({ pharmacy_status: 'SUSPENDED', pharmacy_is_active: false }, 'GET');
    expect(r.deny).toBe(false);
  });

  test('SUSPENDED (isActive false) allows HEAD and OPTIONS', () => {
    expect(pharmacyStatusDenial({ pharmacy_status: 'SUSPENDED', pharmacy_is_active: false }, 'HEAD').deny).toBe(false);
    expect(pharmacyStatusDenial({ pharmacy_status: 'SUSPENDED', pharmacy_is_active: false }, 'OPTIONS').deny).toBe(false);
  });

  test('SUSPENDED (isActive false) denies POST with PHARMACY_SUSPENDED', () => {
    const r = pharmacyStatusDenial({ pharmacy_status: 'SUSPENDED', pharmacy_is_active: false }, 'POST');
    expect(r).toMatchObject({ deny: true, code: 'PHARMACY_SUSPENDED' });
  });

  test('SUSPENDED (isActive false) denies PATCH, PUT, DELETE', () => {
    for (const m of ['PATCH', 'PUT', 'DELETE']) {
      const r = pharmacyStatusDenial({ pharmacy_status: 'SUSPENDED', pharmacy_is_active: false }, m);
      expect(r).toMatchObject({ deny: true, code: 'PHARMACY_SUSPENDED' });
    }
  });

  test('VERIFIED + isActive true: no status block', () => {
    expect(pharmacyStatusDenial({ pharmacy_status: 'VERIFIED', pharmacy_is_active: true }, 'POST').deny).toBe(false);
  });

  test('PENDING + isActive true: no status block (workflow state, not permission)', () => {
    expect(pharmacyStatusDenial({ pharmacy_status: 'PENDING', pharmacy_is_active: true }, 'POST').deny).toBe(false);
  });

  test('null row: no block (defensive)', () => {
    expect(pharmacyStatusDenial(null, 'POST').deny).toBe(false);
  });

  test('lowercase method is normalized', () => {
    expect(pharmacyStatusDenial({ pharmacy_status: 'SUSPENDED', pharmacy_is_active: false }, 'get').deny).toBe(false);
    expect(pharmacyStatusDenial({ pharmacy_status: 'SUSPENDED', pharmacy_is_active: false }, 'post').deny).toBe(true);
  });
});

describe('auth.js wiring (V9 static)', () => {
  const authSource = fs.readFileSync(
    path.join(__dirname, '..', 'src', 'middleware', 'auth.js'),
    'utf8'
  );

  test('auth.js imports pharmacyStatusDenial from the extracted helper', () => {
    expect(authSource).toContain("require('./pharmacy-status')");
    expect(authSource).toContain('pharmacyStatusDenial');
  });

  test('auth.js calls pharmacyStatusDenial with row and req.method', () => {
    expect(authSource).toMatch(/pharmacyStatusDenial\s*\(\s*row\s*,\s*req\.method\s*\)/);
  });

  test('auth.js does not inline the status gate (helper holds the policy)', () => {
    // The refactor moved the status policy into pharmacyStatusDenial. The
    // only correct proof is that auth.js does not itself branch on
    // row.pharmacy_is_active or row.pharmacy_status — those are the markers
    // of the pre-refactor inline implementation. The code strings
    // 'PHARMACY_CLOSED' / 'PHARMACY_SUSPENDED' do legitimately appear in
    // auth.js's httpStatusFor lookup table (line ~226), which is not the
    // status gate; those are excluded from this check by construction since
    // we assert on the field access, not on the string literal.
    expect(authSource).not.toMatch(/row\.pharmacy_is_active\s*===\s*false/);
    expect(authSource).not.toMatch(/row\.pharmacy_status\s*===\s*['"]CLOSED['"]/);
  });
});

describe('loginUser refuses CLOSED (V9 static)', () => {
  const loginSource = fs.readFileSync(
    path.join(__dirname, '..', 'src', 'domains', 'auth', 'pharmacy', 'pharmacy-auth.service.js'),
    'utf8'
  );

  test('loginUser contains a CLOSED branch', () => {
    expect(loginSource).toContain("'PHARMACY_CLOSED'");
    expect(loginSource).toContain("user.Pharmacy.status === 'CLOSED'");
  });

  test('the CLOSED check appears after the bcrypt compare (no enumeration oracle)', () => {
    const bcryptIdx = loginSource.indexOf('verifyPin(');
    const closedIdx = loginSource.indexOf("user.Pharmacy.status === 'CLOSED'");
    expect(bcryptIdx).toBeGreaterThan(-1);
    expect(closedIdx).toBeGreaterThan(bcryptIdx);
  });
});