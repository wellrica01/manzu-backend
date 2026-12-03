// src/core/authz/check-capability.js
// Per-field capability check for handlers that dispatch by request field
// (e.g. PATCH /medications/:id where { stock } needs inventory.receive,
// { price } needs inventory.price.edit, etc.).
//
// Respects SEC_ENFORCE the same way requireCapability does:
//   'off'     -> no checks (used before the module is wired)
//   'log'     -> shadow: allow, no deny event emitted here (route-level
//                requireCapability already logs denials)
//   'enforce' -> throw FORBIDDEN_CAPABILITY
//
// The caller is responsible for the audit event, if any. This helper only
// makes the authorization decision.

const { can } = require('./can');
const { modeFor } = require('./require-capability');

function checkCapability(actor, capability, opts) {
  if (!actor) {
    const e = new Error('Authentication required.');
    e.status = 401;
    e.code = 'UNAUTHENTICATED';
    throw e;
  }
  const mode = modeFor(capability);
  if (mode === 'off') return;
  if (can(actor, capability, opts && opts.resource)) return;
  if (mode === 'log') return;
  const e = new Error('You do not have permission to do this.');
  e.status = 403;
  e.code = 'FORBIDDEN_CAPABILITY';
  e.details = { capability };
  throw e;
}

module.exports = { checkCapability };