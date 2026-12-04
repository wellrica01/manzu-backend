'use strict';
// tests/authorization-matrix.test.js
// V14: authorization matrix. Role x route, driven from the policy registry.
//
// For each route with a declared capability, for each role:
//   expected allow = can(actor, capability) AND role is admitted by authorizeRoles (if present)
//   expected deny  = 403 (from authorizeRoles or requireCapability, whichever fires first)
//
// "allow" is asserted as `not 403`, because a handler can legitimately 400/404/500
// on an empty body. V14's job is capability enforcement, not body validation.
// "deny" is asserted as exactly 403.
//
// This test would have caught the preflight bug (5-7 routes 403-for-everyone in
// enforce because their capability was unknown to CAPABILITIES).

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-matrix-secret-0123456789abcdef';
process.env.SEC_ENFORCE = 'enforce';
process.env.NODE_ENV = 'test';

// --- Mock prisma so authenticatePharmacy's loadPharmacyActor returns an actor ---
const mockQueryRaw = jest.fn();
jest.mock('../src/core/database/prisma', () => ({
  $queryRaw: (...args) => mockQueryRaw(...args),
}));

// --- Mock side-effect dependencies so denials don't hit real services ---
jest.mock('../src/domains/pharmacy/detection/alert.service', () => ({
  sendToUsers: jest.fn().mockResolvedValue({ sent: 0 }),
}));
jest.mock('../src/core/audit/security-event', () => ({
  record: jest.fn().mockResolvedValue(undefined),
}));
jest.mock('../src/core/throttle', () => ({
  hit: jest.fn().mockResolvedValue({ count: 1 }),
}));

// V14: kill the rate limiter for the matrix. 249 sequential requests would
// otherwise trip RATE_LIMITED on the 20th or so, and every subsequent deny
// would see 429 instead of 403. Rate limiting has its own test.
jest.mock('../src/middleware/rate-limiting', () => {
  const pass = (req, res, next) => next();
  // Every limiter src/middleware/rate-limiting.js exports, plus a Proxy fallback
  // so a future export that this matrix does not know about still resolves
  // to passthrough. Rate limiting has its own test; this matrix is about auth.
  const explicit = {
    apiLimiter: pass,
    authLimiter: pass,
    sessionLimiter: pass,
    checkoutLimiter: pass,
    registerLimiter: pass,
  };
  return new Proxy(explicit, {
    get(t, k) { return t[k] !== undefined ? t[k] : pass; },
  });
});

// The global tests/setup.js stubs expo-server-sdk, file-type, isomorphic-dompurify,
// sharp, @sentry/node, twilio, @sendgrid/mail, @supabase/supabase-js. If a route
// pulls in a package not in that list, that's a setup gap; add it to setup.js.

const path = require('path');
const jwt = require('jsonwebtoken');
const express = require('express');
const request = require('supertest');

const { createApp } = require('../src/app');
const { can } = require('../src/core/authz/can');
const { analyzeAll, analyzeFile } = require('../src/core/authz/policy-registry');
const { ROLES } = require('../src/core/authz/capabilities');

const ROLES_LIST = Object.values(ROLES);
const ROUTES_DIR = path.join(__dirname, '..', 'src', 'routes');
const FILE_FOR = {
  '/api/pharmacy': ['pharmacy.js', 'pharmacy-activity.js'],
  '/api/auth': ['auth.js', 'session.js'],
  '/api': ['devices.js'],
};

// --- Per-route authorizeRoles extractor (re-parses source; simple and exact) ---
const authorizeRolesByPath = new Map();
for (const file of ['pharmacy.js', 'auth.js', 'devices.js', 'pharmacy-activity.js']) {
  const fp = path.join(ROUTES_DIR, file);
  const src = require('fs').readFileSync(fp, 'utf8');
  // Walk routes with a similar regex to policy-registry; capture the chain head.
  const RE = /router\.(get|post|put|patch|delete|all)\s*\(\s*(['"])([^'"]+)\2([\s\S]*?)(?=router\.(?:get|post|put|patch|delete|all)\s*\(|^\}\s*|(?![\s\S]))/gm;
  let m;
  while ((m = RE.exec(src)) !== null) {
    const rest = m[4] || '';
    // Look for authorizeRoles(<args>) before the handler.
    const cut = rest.search(/\basync\b|\bfunction\b|\(\s*req\b/);
    const head = cut >= 0 ? rest.slice(0, cut) : rest;
    const am = /authorizeRoles\s*\(([^)]*)\)/.exec(head);
    if (!am) continue;
    const roles = Array.from(am[1].matchAll(/['"]([A-Z_]+)['"]/g)).map((x) => x[1]);
    const prefixMap = { 'pharmacy.js': '/api/pharmacy', 'pharmacy-activity.js': '/api/pharmacy', 'auth.js': '/api/auth', 'session.js': '/api/auth', 'devices.js': '/api' };
    const key = `${m[1].toUpperCase()} ${prefixMap[file] + m[3]}`;
    authorizeRolesByPath.set(key, roles);
  }
}

// Filter to routes that (a) declare a capability and (b) belong to the pharmacy/auth/devices surface.
const ALL = analyzeAll(ROUTES_DIR);
const SCOPED_PREFIXES = ['/api/pharmacy', '/api/auth'];
const SCOPED_EXACT = ['/api/auth/devices/']; // devices.js paths are '/api/auth/devices/...'
// The policy registry derives pharmacy-activity.js routes at '/api/pharmacy/<path>'
// from MOUNTS, but the router is actually mounted *inside* pharmacy.js at
// '/activity' (pharmacy.js:1626). So 'GET /summary' really lives at
// '/api/pharmacy/activity/summary', not '/api/pharmacy/summary'. That's a
// registry bug (ticketed), and until it's fixed the matrix skips those routes.
// They are covered by tests/pharmacy-activity-route.test.js which mounts the
// router at its real prefix.
const ACTIVITY_SUBPATHS_PREFIX_BUG = new Set(['/summary', '/security/overview']);

const ROUTES = ALL.filter((r) => {
  if (!r.policy || r.policy.type !== 'capability' || !r.policy.capability) return false;
  if (r.path.startsWith('/api/pharmacy/') && ACTIVITY_SUBPATHS_PREFIX_BUG.has(r.path.slice('/api/pharmacy'.length))) return false;
  if (SCOPED_PREFIXES.some((p) => r.path === p || r.path.startsWith(p + '/'))) return true;
  if (SCOPED_EXACT.some((p) => r.path.startsWith(p))) return true;
  return false;
});

// --- Test app + per-role JWT ---
const app = createApp();

function tokenFor(role) {
  return jwt.sign(
    { userId: 1, pharmacyId: 100, role, iss: 'manzu', aud: 'pharmacy' },
    process.env.JWT_SECRET,
    { expiresIn: '5m' },
  );
}

function actorRowFor(role) {
  return {
    user_id: 1, user_status: 'ACTIVE', token_version: 0,
    must_change_pin: false, role, pharmacy_id: 100, locked_until: null,
    pharmacy_status: 'VERIFIED', pharmacy_is_active: true,
    family_alive: true, device_approval_required: false, device_ok: true,
  };
}

function actorFor(role) {
  return { type: 'pharmacy_user', id: 1, pharmacyId: 100, role };
}

function expectedOutcome(role, cap, authorizeRoles) {
  if (authorizeRoles && !authorizeRoles.includes(role)) return 'deny';
  return can(actorFor(role), cap) ? 'allow' : 'deny';
}

// Route paths may include :params; substitute a number. No route reached here
// should be sensitive to the actual id value for the purpose of hitting the
// capability middleware (which runs before any handler).
function urlOf(routePath) {
  // :userId routes target a *different* user than the caller. Using the same id
  // trips the handler's self-target rules ('Cannot suspend your own account'),
  // which are correct business rules, not capability denials. Substitute '2'
  // for :userId so the target is a distinct user; the actor's JWT is still id 1.
  if (routePath.includes(':userId')) {
    return routePath.replace(/:userId\b/g, '2').replace(/:\w+/g, '1');
  }
  return routePath.replace(/:\w+/g, '1');
}

// Routes needing a body: not necessary here because capability/authorizeRoles
// fire before body validators in every case (they are immediately after
// authenticatePharmacy). Empty body is fine for the 403 path and the "not 403"
// assertion.

describe('V14 authorization matrix', () => {
  test('the scoped route set is non-empty (guards against a bad filter)', () => {
    expect(ROUTES.length).toBeGreaterThan(20);
  });

  for (const route of ROUTES) {
    const key = `${route.method} ${route.path}`;
    const authorizeRoles = authorizeRolesByPath.get(key) || null;
    for (const role of ROLES_LIST) {
      const exp = expectedOutcome(role, route.policy.capability, authorizeRoles);
      test(`${role.padEnd(10)} ${route.method.padEnd(6)} ${route.path} [${route.policy.capability}] → ${exp}`, async () => {
        mockQueryRaw.mockReset();
        mockQueryRaw.mockResolvedValueOnce([actorRowFor(role)]);
        const res = await request(app)
          [route.method.toLowerCase()](urlOf(route.path))
          .set('Authorization', 'Bearer ' + tokenFor(role));
        if (exp === 'deny') {
          if (res.status !== 403) {
            throw new Error(`expected 403 (deny) but got ${res.status} body=${JSON.stringify(res.body)} on ${key} as ${role}`);
          }
        } else {
          if (res.status === 403) {
            throw new Error(`expected not-403 (allow) but got 403 body=${JSON.stringify(res.body)} on ${key} as ${role}. If this is a requireCapability denial, the catalogue is missing '${route.policy.capability}' for role '${role}'. If it is authorizeRoles, the route chain is being misread.`);
          }
        }
      });
    }
  }
});
