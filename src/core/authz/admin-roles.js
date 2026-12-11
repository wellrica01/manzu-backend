/**
 * ADMIN ROLE VOCABULARY AND COMBINATION RULES (Doc 3 section 3)
 *
 * One source of truth for which role names exist and which combinations may be held by
 * one person. Used when an invitation is created (A-03c) and, later, when a grant is
 * added (A-04 / A-06) and by the nightly re-check.
 *
 * Doc 3 3.4.3 forbids: RX_REVIEWER with FINANCE, OPERATIONS or SUPER_ADMIN;
 * FINANCE with SUPER_ADMIN or CATALOGUE; COMPLIANCE with anything except read roles.
 * Doc 3 does not name the "read roles". SUPPORT is the only read-only bundle in its
 * matrix, so SUPPORT is the only role allowed to sit beside COMPLIANCE. Revisit if a
 * second read-only role is added.
 */

const ADMIN_ROLES = Object.freeze(['SUPER_ADMIN', 'OPERATIONS', 'SUPPORT', 'RX_REVIEWER', 'FINANCE', 'CATALOGUE', 'COMPLIANCE']);
const READ_ONLY_ROLES = Object.freeze(['SUPPORT']);

const FORBIDDEN_PAIRS = Object.freeze([
  ['RX_REVIEWER', 'FINANCE'],
  ['RX_REVIEWER', 'OPERATIONS'],
  ['RX_REVIEWER', 'SUPER_ADMIN'],
  ['FINANCE', 'SUPER_ADMIN'],
  ['FINANCE', 'CATALOGUE'],
]);

class RoleSetError extends Error {
  constructor(reason, message) {
    super(message);
    this.name = 'RoleSetError';
    this.status = 400;
    this.code = 'VALIDATION_ERROR';
    this.reason = reason;
  }
}

/** Returns the roles de-duplicated, upper-cased and sorted, or throws RoleSetError. */
function validateRoleSet(input) {
  if (!Array.isArray(input) || input.length === 0) throw new RoleSetError('EMPTY', 'At least one role is required.');
  const roles = [...new Set(input.map((r) => String(r).trim().toUpperCase()))].sort();

  for (const role of roles) {
    if (!ADMIN_ROLES.includes(role)) throw new RoleSetError('UNKNOWN_ROLE', 'Unknown role: ' + role + '.');
  }
  for (const [a, b] of FORBIDDEN_PAIRS) {
    if (roles.includes(a) && roles.includes(b)) {
      throw new RoleSetError('FORBIDDEN_COMBINATION', a + ' cannot be combined with ' + b + ' (the checker would no longer be independent).');
    }
  }
  if (roles.includes('COMPLIANCE') && roles.some((r) => r !== 'COMPLIANCE' && !READ_ONLY_ROLES.includes(r))) {
    throw new RoleSetError('FORBIDDEN_COMBINATION', 'COMPLIANCE can only be combined with read-only roles.');
  }
  return roles;
}

/**
 * The legacy AdminUser.role enum still drives authorizeRoles('ADMIN','SUPER_ADMIN') on the
 * 81 admin routes until A-04 moves them to capabilities. A SUPER_ADMIN grant maps to
 * SUPER_ADMIN; every other role maps to SUPPORT, which that gate does NOT accept, so an
 * invitee with a narrow role never inherits full legacy admin access in the meantime.
 */
function legacyRoleFor(roles) {
  return roles.includes('SUPER_ADMIN') ? 'SUPER_ADMIN' : 'SUPPORT';
}

module.exports = { ADMIN_ROLES, FORBIDDEN_PAIRS, RoleSetError, validateRoleSet, legacyRoleFor };
