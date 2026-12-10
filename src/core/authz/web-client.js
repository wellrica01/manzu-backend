// src/core/authz/web-client.js
// P-17: the browser portal is a reduced client. A token issued to the web carries `client: 'web'`
// and may use only the capabilities and routes listed here. Everything else is refused, so a stolen
// web token (for example through a script-injection bug) cannot reach bank, team, export or revenue.
//
// Two layers, because the codebase has both styles of route:
//   1. can() refuses any capability outside WEB_CAPABILITIES for a web actor. This covers requireCapability
//      routes and shaped responses (the dashboard drops revenue fields).
//   2. isWebRouteAllowed() is a deny-by-default route list used by the session guard. This covers legacy
//      routes that check only a role.
//
// The `client` value comes from the X-Client header at login. It limits what a stolen web token can do; it is
// not a defence against the account owner, who can sign in from the mobile app anyway.

const WEB_CLIENT = 'web';
const MOBILE_CLIENT = 'mobile';

// Capabilities a web token may use. Names are the ones in capabilities.js.
const WEB_CAPABILITIES = Object.freeze(new Set([
  'orders.view',
  'orders.progress',
  'inventory.view',
  'inventory.receive',
  'sales.lookup',
  'dashboard.view',
  'dashboard.ops',
  'profile.view',
  'hours.view',
  'self.pin.change',
]));

// [METHOD, path pattern]. Paths are matched without the query string.
const ID = '[0-9]+';
const WEB_ROUTES = Object.freeze([
  ['GET', /^\/api\/pharmacy\/orders$/],
  ['GET', new RegExp(`^/api/pharmacy/orders/${ID}$`)],
  ['PATCH', new RegExp(`^/api/pharmacy/orders/${ID}$`)],
  ['GET', /^\/api\/pharmacy\/medications$/],
  ['GET', /^\/api\/pharmacy\/medications\/catalog$/],
  ['POST', new RegExp(`^/api/pharmacy/medications/${ID}/receive$`)],
  ['GET', /^\/api\/pharmacy\/sales\/lookup$/],
  ['GET', /^\/api\/pharmacy\/dashboard$/],
  ['GET', /^\/api\/pharmacy\/profile$/],
  ['PATCH', /^\/api\/pharmacy\/profile$/],
 ['POST', /^\/api\/pharmacy\/profile\/logo$/],
  ['POST', /^\/api\/pharmacy\/operating-hours$/],
  ['GET', /^\/api\/pharmacy\/operating-hours$/],
  ['GET', /^\/api\/auth\/me$/],
  ['POST', /^\/api\/auth\/logout$/],
  ['PATCH', /^\/api\/auth\/change-password$/],
]);

/** 'web' only when the header says so exactly; anything else is the default (mobile) client. */
function clientFromHeader(value) {
  const v = Array.isArray(value) ? value[0] : value;
  return typeof v === 'string' && v.trim().toLowerCase() === WEB_CLIENT ? WEB_CLIENT : MOBILE_CLIENT;
}

function clientFromRequest(req) {
  return clientFromHeader(req && req.headers ? req.headers['x-client'] : undefined);
}

function isWebActor(actor) {
  return Boolean(actor && actor.client === WEB_CLIENT);
}

function webAllowsCapability(capability) {
  return WEB_CAPABILITIES.has(capability);
}

function isWebRouteAllowed(method, originalUrl) {
  const path = String(originalUrl || '').split('?')[0].replace(/\/+$/, '') || '/';
  const m = String(method || '').toUpperCase();
  return WEB_ROUTES.some(([verb, re]) => verb === m && re.test(path));
}

/** Capabilities to show a client: the role's list, narrowed to the web set for a web token. */
function capabilitiesForClient(roleCapabilities, client) {
  const list = Array.isArray(roleCapabilities) ? roleCapabilities : [];
  return client === WEB_CLIENT ? list.filter((c) => WEB_CAPABILITIES.has(c)) : list;
}

module.exports = {
  WEB_CLIENT,
  MOBILE_CLIENT,
  WEB_CAPABILITIES,
  clientFromHeader,
  clientFromRequest,
  isWebActor,
  webAllowsCapability,
  isWebRouteAllowed,
  capabilitiesForClient,
};
