const { findAdminsWithoutGrants } = require('../scripts/check-admin-grants');

const grant = (role, revokedAt = null) => ({ role, revokedAt });

describe('A-01 admin grant completeness', () => {
  test('flags an active admin with no grants', () => {
    const result = findAdminsWithoutGrants([
      { id: 1, email: 'a@x.ng', disabledAt: null, AdminRoleGrants: [] },
    ]);
    expect(result.map((a) => a.id)).toEqual([1]);
  });

  test('passes an active admin with one active grant', () => {
    const result = findAdminsWithoutGrants([
      { id: 2, email: 'b@x.ng', disabledAt: null, AdminRoleGrants: [grant('OPERATIONS')] },
    ]);
    expect(result).toEqual([]);
  });

  test('flags an admin whose only grants are revoked', () => {
    const result = findAdminsWithoutGrants([
      { id: 3, email: 'c@x.ng', disabledAt: null, AdminRoleGrants: [grant('FINANCE', new Date())] },
    ]);
    expect(result.map((a) => a.id)).toEqual([3]);
  });

  test('ignores disabled admins even with no grants', () => {
    const result = findAdminsWithoutGrants([
      { id: 4, email: 'd@x.ng', disabledAt: new Date(), AdminRoleGrants: [] },
    ]);
    expect(result).toEqual([]);
  });

  test('ignores INVITED accounts (activatedAt null) but not active ones', () => {
    const result = findAdminsWithoutGrants([
      { id: 6, email: 'f@x.ng', disabledAt: null, activatedAt: null, AdminRoleGrants: [] },
      { id: 7, email: 'g@x.ng', disabledAt: null, activatedAt: new Date(), AdminRoleGrants: [] },
    ]);
    expect(result.map((a) => a.id)).toEqual([7]);
  });

  test('handles a missing grants relation and an empty list', () => {
    expect(findAdminsWithoutGrants([{ id: 5, email: 'e@x.ng', disabledAt: null }]).map((a) => a.id)).toEqual([5]);
    expect(findAdminsWithoutGrants([])).toEqual([]);
    expect(findAdminsWithoutGrants(undefined)).toEqual([]);
  });
});