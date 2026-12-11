// src/core/authz/payload-hash.js
// A step-up is bound to ONE request: its method, path and body (Doc 3 4.6). The hash is
// computed here, on the server, by both the step-up endpoint (from what the client says it is
// about to send) and the guard (from the request that actually arrives), so the browser never
// has to reproduce the canonical form.

const crypto = require('crypto');

function canonicalize(value) {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value && typeof value === 'object' && !(value instanceof Date)) {
    return Object.keys(value).sort().reduce((out, key) => {
      if (value[key] !== undefined) out[key] = canonicalize(value[key]);
      return out;
    }, {});
  }
  return value;
}

function normalizePath(path) {
  const clean = String(path || '').split('?')[0].split('#')[0];
  return clean.length > 1 ? clean.replace(/\/+$/, '') : clean;
}

function hashPayload({ method, path, body }) {
  const subject = { method: String(method || '').toUpperCase(), path: normalizePath(path), body: canonicalize(body === undefined || body === null ? {} : body) };
  return crypto.createHash('sha256').update(JSON.stringify(subject)).digest('hex');
}

function hashRequest(req) {
  return hashPayload({ method: req.method, path: (req.baseUrl || '') + (req.path || ''), body: req.body });
}

module.exports = { canonicalize, hashPayload, hashRequest, normalizePath };
