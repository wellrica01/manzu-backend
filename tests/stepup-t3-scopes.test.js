// tests/stepup-t3-scopes.test.js
// C1: T3_SCOPES must match the actual requireStepUp calls on T3 routes,
// and the 403 body must carry `tier` so the mobile can decide to sign
// rather than prompt for a PIN.

const { isT3Scope, T3_SCOPES } = require('../src/domains/auth/pharmacy/stepup.service');

describe('T3_SCOPES', () => {
  test.each(['manager.transfer', 'banking.update'])('%s is T3', (scope) => {
    expect(isT3Scope(scope)).toBe(true);
  });

  test.each([
    'banking.verify',       // T2 route
    'sales.export',         // T2 route
    'inventory.adjust',     // T2 approve-adjustment
  ])('%s is not T3', (scope) => {
    expect(isT3Scope(scope)).toBe(false);
  });

  test('the placeholder scopes are not in the set', () => {
    expect(T3_SCOPES.has('banking.manage')).toBe(false);
    expect(T3_SCOPES.has('team.manage')).toBe(false);
  });
});