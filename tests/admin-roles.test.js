const { validateRoleSet, legacyRoleFor, ADMIN_ROLES } = require('../src/core/authz/admin-roles');

describe('admin role rules (Doc 3 section 3)', () => {
  test('there are exactly the seven Doc 3 roles', () => {
    expect([...ADMIN_ROLES].sort()).toEqual(['CATALOGUE', 'COMPLIANCE', 'FINANCE', 'OPERATIONS', 'RX_REVIEWER', 'SUPER_ADMIN', 'SUPPORT']);
  });

  test('normalises case and duplicates and sorts', () => {
    expect(validateRoleSet(['operations', 'SUPPORT', 'Operations'])).toEqual(['OPERATIONS', 'SUPPORT']);
  });

  test.each([
    [[], 'EMPTY'], [undefined, 'EMPTY'], ['SUPPORT', 'EMPTY'], [['ROOT'], 'UNKNOWN_ROLE'],
  ])('rejects %j (%s)', (input, reason) => {
    expect(() => validateRoleSet(input)).toThrow(expect.objectContaining({ reason }));
  });

  test.each([
    ['RX_REVIEWER', 'FINANCE'], ['RX_REVIEWER', 'OPERATIONS'], ['RX_REVIEWER', 'SUPER_ADMIN'],
    ['FINANCE', 'SUPER_ADMIN'], ['FINANCE', 'CATALOGUE'],
    ['COMPLIANCE', 'FINANCE'], ['COMPLIANCE', 'SUPER_ADMIN'], ['COMPLIANCE', 'OPERATIONS'],
  ])('forbids %s together with %s (either order)', (a, b) => {
    expect(() => validateRoleSet([a, b])).toThrow(expect.objectContaining({ reason: 'FORBIDDEN_COMBINATION' }));
    expect(() => validateRoleSet([b, a])).toThrow(expect.objectContaining({ reason: 'FORBIDDEN_COMBINATION' }));
  });

  test('allows independent and read-only combinations', () => {
    expect(validateRoleSet(['OPERATIONS', 'CATALOGUE'])).toEqual(['CATALOGUE', 'OPERATIONS']);
    expect(validateRoleSet(['COMPLIANCE', 'SUPPORT'])).toEqual(['COMPLIANCE', 'SUPPORT']);
    expect(validateRoleSet(['FINANCE', 'SUPPORT'])).toEqual(['FINANCE', 'SUPPORT']);
    expect(validateRoleSet(['SUPER_ADMIN'])).toEqual(['SUPER_ADMIN']);
  });

  test('legacy role: only SUPER_ADMIN keeps the legacy gate open; everything else maps to SUPPORT', () => {
    expect(legacyRoleFor(['SUPER_ADMIN'])).toBe('SUPER_ADMIN');
    expect(legacyRoleFor(['OPERATIONS', 'SUPPORT'])).toBe('SUPPORT');
    expect(legacyRoleFor(['FINANCE'])).toBe('SUPPORT');
    expect(['ADMIN', 'SUPER_ADMIN']).not.toContain(legacyRoleFor(['CATALOGUE']));
  });
});
