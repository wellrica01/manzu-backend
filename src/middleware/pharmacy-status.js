// src/middleware/pharmacy-status.js
// SEC / Doc 2 section 6.1 / V9: the pharmacy status gate. Extracted from
// middleware/auth.js so the read/write distinction is unit-testable
// without booting the auth middleware and its Prisma query.

const READ_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

// Returns { deny: true, code, message } when the row's pharmacy status
// forbids the current request; otherwise { deny: false }.
//
//   CLOSED (status === "CLOSED")          -> deny every method
//   SUSPENDED (isActive === false, not CLOSED) -> deny non-read methods
//   PENDING / VERIFIED / other            -> no status block here
function pharmacyStatusDenial(row, method) {
  if (!row) return { deny: false };
  if (row.pharmacy_status === 'CLOSED') {
    return { deny: true, code: 'PHARMACY_CLOSED', message: 'Pharmacy closed' };
  }
  if (row.pharmacy_is_active === false) {
    if (!READ_METHODS.has(String(method || '').toUpperCase())) {
      return { deny: true, code: 'PHARMACY_SUSPENDED', message: 'Pharmacy suspended' };
    }
  }
  return { deny: false };
}

module.exports = { pharmacyStatusDenial, READ_METHODS };
