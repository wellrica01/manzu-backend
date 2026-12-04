// src/domains/pharmacy/profile/profile-restrictions.js
// SEC-22 / Doc 2 section 4.1: licenseNumber, latitude, and longitude are
// identity-verified fields. Only the Doc 3 admin change-request queue may
// alter them (not yet built). A MANAGER saving their profile must not be able
// to change them via PATCH /profile, so the route strips them from the parsed
// input and reports which fields were ignored.
//
// This helper is pure (no side effects, no DB), so its behaviour is directly
// testable without booting the router.

const RESTRICTED_PROFILE_FIELDS = Object.freeze(['licenseNumber', 'latitude', 'longitude']);

/**
 * Strip restricted fields from a parsed pharmacy object.
 * @param {object} pharmacy - Parsed pharmacy object from editProfileSchema.
 * @returns {{ sanitizedPharmacy: object, notApplied: string[] }}
 *   sanitizedPharmacy is a shallow clone with the restricted fields removed;
 *   notApplied lists only the restricted fields that were actually present
 *   in the input (so the client can distinguish "ignored" from "not sent").
 */
function applyProfileRestrictions(pharmacy) {
  const input = pharmacy || {};
  const notApplied = RESTRICTED_PROFILE_FIELDS.filter((f) =>
    Object.prototype.hasOwnProperty.call(input, f)
  );
  const sanitizedPharmacy = { ...input };
  for (const f of RESTRICTED_PROFILE_FIELDS) delete sanitizedPharmacy[f];
  return { sanitizedPharmacy, notApplied };
}

module.exports = { applyProfileRestrictions, RESTRICTED_PROFILE_FIELDS };