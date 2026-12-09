// src/core/authz/require-capability.js
// requireCapability(capability, opts) - returns middleware tagged with a
// policy. Doc 1 S4.2.
//
// Env:
//   SEC_ENFORCE         'off' | 'log' | 'enforce' (default 'off')
//   SEC_ENFORCE_GROUPS  'inventory:enforce,sales:log' (group = capability
//                       prefix before the first dot). Overrides SEC_ENFORCE
//                       per group.
//
// Modes:
//   off      - no checks, no events (used before the module is wired to routes)
//   log      - runs can(); on deny, writes security.capability.denied with
//              mode:'shadow' and lets the request through (shadow mode)
//   enforce  - runs can(); on deny, writes the event with mode:'enforce',
//              then returns 403 FORBIDDEN_CAPABILITY
//
// Actor resolution (transitional, until FND-05 wires the context):
//   1. currentActor() from AsyncLocalStorage
//   2. req.user in the legacy JWT shape -> synthesized actor
//   3. deny
// The fallback goes through the same can() checks, so deny-by-default holds
// on the fallback path too.

const throttle = require('../throttle');
const { evaluateInline } = require('../detection/evaluator');
const alert = require('../../domains/pharmacy/detection/alert.service');
const { can } = require('./can');
const { currentActor } = require('../context/actor-context');
const { sendError } = require('../errors/send-error');
const security = require('../audit/security-event');

function modeFor(capability) {
  const top = (process.env.SEC_ENFORCE || 'off').toLowerCase();
  const groups = process.env.SEC_ENFORCE_GROUPS || '';
  const group = String(capability).split('.')[0];
  for (const pair of groups.split(',')) {
    const [g, m] = pair.split(':').map((s) => s && s.trim().toLowerCase());
    if (g && m && g === group) return m;
  }
  return top;
}

function actorFromRequest(req) {
  const ctx = currentActor();
  if (ctx) return ctx;
  if (req && req.user) {
    if (req.user.userId != null && req.user.pharmacyId != null) {
      return {
        type: 'pharmacy_user',
        id: req.user.userId,
        pharmacyId: req.user.pharmacyId,
        role: req.user.role,
        sessionId: req.user.sid || null,
        client: req.user.client || null,
      };
    }
    if (req.user.adminId != null) {
      return {
        type: 'admin',
        id: req.user.adminId,
        role: req.user.role,
        sessionId: req.user.sid || null,
      };
    }
  }
  return null;
}

function requireCapability(capability, opts) {
  if (!capability || typeof capability !== 'string') {
    throw new TypeError('requireCapability(capability, opts): capability is required');
  }
  const options = opts || {};
  const tier = options.tier || 'T0';
  const rate = options.rate || 'read';
  const resourceOf = typeof options.resource === 'function' ? options.resource : null;

  const middleware = async function requireCapabilityMiddleware(req, res, next) {
    const mode = modeFor(capability);
    if (mode === 'off') return next();

    const actor = actorFromRequest(req);
    const resource = resourceOf ? resourceOf(req) : undefined;
    const allowed = actor ? can(actor, capability, resource) : false;

    if (allowed) return next();

    // Deny. Count first (shared throttle store, survives restarts and
    // instances), then record with the count, then let detection decide.
    // Nothing here may turn the 403 into a 500.
    let thr = null;
    try {
      thr = await throttle.hit({
        class: 'detection:privilege_probe',
        key: String(actor.id),
        windowMs: 10 * 60 * 1000,
        max: 10,
        lockoutMinutes: 0, // counting, not blocking
      });
    } catch (_) { /* counting is best-effort */ }

    try {
      await security.record(
        require('../database/prisma'),
        {
          action: 'security.capability.denied',
          entityType: 'Capability',
          entityId: capability,
          severity: 'warning',
          after: { capability, mode, count: thr ? thr.count : undefined },
        },
        { skipFlood: true },
      );
    } catch (_) { /* security.record never throws; defensive only */ }

    try {
      const findings = await evaluateInline(['privilege_probing'], {
        pharmacyId: actor.pharmacyId,
        actor: { id: actor.id, role: actor.role, label: `user:${actor.id}` },
        event: {
          action: 'security.capability.denied',
          occurredAt: new Date(),
          payload: { capability, mode },
        },
        throttle: thr,
      });
      if (findings.length > 0) {
        await alert.deliver(findings, {
          pharmacyId: actor.pharmacyId,
          actor: { id: actor.id, role: actor.role, label: `user:${actor.id}` },
        });

        // P-12 hook #1b: at 10 denied checks, kill the session. Gated behind
        // DETECTION_REVOKE_ENABLED (default off) — the 403 for THIS request
        // still returns; the next request fails on SESSION_REVOKED.
        const wantsRevoke = findings.some((f) => f.detail && f.detail.revoke === true);
        if (wantsRevoke && process.env.DETECTION_REVOKE_ENABLED === 'true') {
          try {
            const sessionService = require('../../domains/auth/pharmacy/pharmacy-session.service');
            await sessionService.revokeAllForUser(actor.id);
          } catch (revokeErr) {
            console.error('privilege_probing revoke failed', { userId: actor.id, message: revokeErr && revokeErr.message });
          }
        }
      }
    } catch (_) { /* detection is best-effort; never blocks the deny */ }

    if (mode === 'log') {
      return next();
    }

    return sendError(res, 403, 'FORBIDDEN_CAPABILITY', undefined, { capability });
  };

  middleware.policy = Object.freeze({
    type: 'capability',
    capability,
    tier,
    rate,
    resource: resourceOf ? 'function' : null,
  });
  return middleware;
}

// requireAnyCapability(capabilities, opts) - passes if the actor holds ANY
// one of the listed capabilities. Used where a route is open to managers
// (activity.view) OR to the actor's own data (self.activity), per Doc 2 §7.1.
//
// Modes and shadow behaviour match requireCapability exactly; the only
// difference is the predicate.
function requireAnyCapability(capabilities, opts) {
  if (!Array.isArray(capabilities) || capabilities.length === 0) {
    throw new TypeError('requireAnyCapability(capabilities, opts): capabilities must be a non-empty array');
  }
  const options = opts || {};
  const tier = options.tier || 'T0';
  const rate = options.rate || 'read';
  const resourceOf = typeof options.resource === 'function' ? options.resource : null;

  const middleware = async function requireAnyCapabilityMiddleware(req, res, next) {
    // mode is per-capability; a request is in "off" only if EVERY cap is off
    const modes = capabilities.map((c) => modeFor(c));
    if (modes.every((m) => m === 'off')) return next();

    const actor = actorFromRequest(req);
    const resource = resourceOf ? resourceOf(req) : undefined;
    const allowed = actor
      ? capabilities.some((c) => can(actor, c, resource))
      : false;

    if (allowed) return next();

     // Deny. Count once for the request (not once per capability), then
    // record with the count, then let detection decide. Nothing here may
    // turn the 403 into a 500.
    const enforceCaps = capabilities.filter((c, i) => modes[i] === 'enforce');

    let thr = null;
    try {
      thr = await throttle.hit({
        class: 'detection:privilege_probe',
        key: String(actor.id),
        windowMs: 10 * 60 * 1000,
        max: 10,
        lockoutMinutes: 0, // counting, not blocking
      });
    } catch (_) { /* counting is best-effort */ }

    for (const capability of (enforceCaps.length > 0 ? enforceCaps : capabilities)) {
      try {
        await security.record(
          require('../database/prisma'),
          {
            action: 'security.capability.denied',
            entityType: 'Capability',
            entityId: capability,
            severity: 'warning',
            after: { capability, mode: modeFor(capability), count: thr ? thr.count : undefined },
          },
          { skipFlood: true },
        );
      } catch (_) { /* defensive only */ }
    }

    try {
      const findings = await evaluateInline(['privilege_probing'], {
        pharmacyId: actor.pharmacyId,
        actor: { id: actor.id, role: actor.role, label: `user:${actor.id}` },
        event: {
          action: 'security.capability.denied',
          occurredAt: new Date(),
          payload: { capability, mode },
        },
        throttle: thr,
      });
      if (findings.length > 0) {
        await alert.deliver(findings, {
          pharmacyId: actor.pharmacyId,
          actor: { id: actor.id, role: actor.role, label: `user:${actor.id}` },
        });

        // P-12 hook #1b: at 10 denied checks, kill the session. Gated behind
        // DETECTION_REVOKE_ENABLED (default off) — the 403 for THIS request
        // still returns; the next request fails on SESSION_REVOKED.
        const wantsRevoke = findings.some((f) => f.detail && f.detail.revoke === true);
        if (wantsRevoke && process.env.DETECTION_REVOKE_ENABLED === 'true') {
          try {
            const sessionService = require('../../domains/auth/pharmacy/pharmacy-session.service');
            await sessionService.revokeAllForUser(actor.id);
          } catch (revokeErr) {
            console.error('privilege_probing revoke failed', { userId: actor.id, message: revokeErr && revokeErr.message });
          }
        }
      }
    } catch (_) { /* detection is best-effort; never blocks the deny */ }

    if (enforceCaps.length === 0) return next(); // all in log mode: shadow-through

    return sendError(res, 403, 'FORBIDDEN_CAPABILITY', undefined, { capabilities });
  };

  middleware.policy = Object.freeze({
    type: 'any-capability',
    capabilities: [...capabilities],
    tier,
    rate,
    resource: resourceOf ? 'function' : null,
  });
  return middleware;
}

module.exports = { requireCapability, requireAnyCapability, actorFromRequest, modeFor };