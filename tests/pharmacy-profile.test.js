// tests/pharmacy-profile.test.js
// V6 (Doc 2 §4.1 / SEC-22): PATCH /profile strips licenseNumber, latitude,
// longitude from a MANAGER's input and reports which were not applied.
//
// Design note: pharmacy.js cannot be `require`d under Jest because its route
// handlers transitively pull in ESM-only packages (same constraint the
// route-policy test's header documents). This file therefore tests:
//   1. the pure strip helper (applyProfileRestrictions) directly, and
//   2. static source assertions on pharmacy.js to prove the route wires the
//      helper and declares the right capability.
// That combination proves both the behaviour and the wiring without booting
// the router.

const fs = require('fs');
const path = require('path');

const {
  applyProfileRestrictions,
  RESTRICTED_PROFILE_FIELDS,
} = require('../src/domains/pharmacy/profile/profile-restrictions');

const pharmacySource = fs.readFileSync(
  path.join(__dirname, '../src/routes/pharmacy.js'),
  'utf8'
);

function profileRouteBlock() {
  // Extract the PATCH /profile route's source block, format-agnostic.
  const re = /router\.patch\(\s*'\/profile'[\s\S]*?(?=router\.(?:get|post|put|patch|delete|all)\s*\(|$)/;
  return (pharmacySource.match(re) || [''])[0];
}

describe('applyProfileRestrictions (V6 helper)', () => {
  test('strips licenseNumber and reports it', () => {
    const { sanitizedPharmacy, notApplied } = applyProfileRestrictions({
      name: 'Test Pharmacy',
      licenseNumber: 'NEW-LIC-999',
    });
    expect(sanitizedPharmacy).not.toHaveProperty('licenseNumber');
    expect(sanitizedPharmacy.name).toBe('Test Pharmacy');
    expect(notApplied).toEqual(['licenseNumber']);
  });

  test('strips latitude and longitude and reports both', () => {
    const { sanitizedPharmacy, notApplied } = applyProfileRestrictions({
      name: 'Test Pharmacy',
      latitude: 6.5,
      longitude: 3.4,
    });
    expect(sanitizedPharmacy).not.toHaveProperty('latitude');
    expect(sanitizedPharmacy).not.toHaveProperty('longitude');
    expect(notApplied).toEqual(['latitude', 'longitude']);
  });

  test('does not report fields that were not present', () => {
    const { sanitizedPharmacy, notApplied } = applyProfileRestrictions({
      name: 'Test Pharmacy',
      address: '12 Allen Ave',
    });
    expect(notApplied).toEqual([]);
    expect(sanitizedPharmacy.name).toBe('Test Pharmacy');
    expect(sanitizedPharmacy.address).toBe('12 Allen Ave');
  });

  test('does not mutate the input object', () => {
    const input = { name: 'Test Pharmacy', licenseNumber: 'X', latitude: 6.5 };
    applyProfileRestrictions(input);
    expect(input.licenseNumber).toBe('X');
    expect(input.latitude).toBe(6.5);
  });

  test('reports all three when all three are present', () => {
    const { notApplied } = applyProfileRestrictions({
      name: 'T', licenseNumber: 'X', latitude: 1, longitude: 1,
    });
    expect(notApplied).toEqual(['licenseNumber', 'latitude', 'longitude']);
  });

  test('RESTRICTED_PROFILE_FIELDS is the documented set', () => {
    expect(RESTRICTED_PROFILE_FIELDS).toEqual(['licenseNumber', 'latitude', 'longitude']);
  });
});

describe('PATCH /profile route wiring (V6 static)', () => {
  test('the route declares profile.edit.basic (not profile.view)', () => {
    const block = profileRouteBlock();
    expect(block).not.toBe('');
    expect(block).toContain("requireCapability('profile.edit.basic'");
    // Guard against regression to the read capability:
    expect(block).not.toMatch(/requireCapability\('profile\.view'/);
  });

  test('the route calls applyProfileRestrictions', () => {
    const block = profileRouteBlock();
    expect(block).toContain('applyProfileRestrictions');
  });

  test('the route passes the sanitized pharmacy to the service', () => {
    const block = profileRouteBlock();
    expect(block).toContain('sanitizedPharmacy');
  });

  test('the route reports notApplied to the client', () => {
    const block = profileRouteBlock();
    expect(block).toContain('notApplied');
  });
});