// src/middleware/client-version.js
// Doc 1 F7 / V10 of the Doc 2 audit: the client version gate.
//
// A request carrying X-App-Version below MIN_APP_VERSION is refused with
// APP_UPDATE_REQUIRED (426) on every route except a small allowlist of
// authentication routes, so a user whose app is outdated can still sign in,
// refresh, learn they must update, and log out.
//
// If X-App-Version is absent, the request is ALLOWED through. This keeps
// currently-released builds (which do not yet send the header) working
// until the mobile build that sends it reaches >90% adoption. Set
// REQUIRE_APP_VERSION=1 to make a missing header a refusal (that is the
// retirement step for pre-header builds, not a day-one change).

const MIN_APP_VERSION = process.env.MIN_APP_VERSION || '0.0.0';
const REQUIRE_APP_VERSION = process.env.REQUIRE_APP_VERSION === '1';

// Routes reachable by any client regardless of version, so an outdated
// build can authenticate and be guided to update. Prefix match.
const VERSION_BYPASS_PREFIXES = Object.freeze([
  '/health',
  '/api/auth/',
]);

const SAFE_VERSION = /^[0-9A-Za-z._-]{1,32}$/;

// "1.2.3" -> [1,2,3]. Non-numeric tail ('1.2.3-beta') is ignored;
// truncated to the leading three numeric segments. Returns null for
// unparseable input so the caller can decide (today: allow).
function parseVersion(v) {
  if (typeof v !== 'string' || !SAFE_VERSION.test(v)) return null;
  const parts = v.split('.').slice(0, 3).map((p) => {
    const n = parseInt(p, 10);
    return Number.isFinite(n) && n >= 0 ? n : null;
  });
  if (parts.some((p) => p === null)) return null;
  while (parts.length < 3) parts.push(0);
  return parts;
}

// Compare two parsed versions. Returns -1, 0, or 1.
//   compareParsed([1,2,3], [1,2,4]) === -1
function compareParsed(a, b) {
  for (let i = 0; i < 3; i++) {
    if (a[i] < b[i]) return -1;
    if (a[i] > b[i]) return 1;
  }
  return 0;
}

// True when the client must update. Absent / unparseable header -> false
// (allow), unless REQUIRE_APP_VERSION=1 is set, in which case missing
// is a refusal (that retirement step is a deliberate env flip, not a
// code change).
function clientMustUpdate(appVersion, minAppVersion) {
  const min = parseVersion(minAppVersion);
  if (!min) return false; // no minimum configured -> never refuse
  if (!appVersion) return REQUIRE_APP_VERSION; // absent header:
  const client = parseVersion(appVersion);
  if (!client) return REQUIRE_APP_VERSION; // unparseable: same as absent
  return compareParsed(client, min) < 0;
}

// True when the route is version-bypassed (auth surface). Path-only check,
// no query string, no trailing slash normalisation needed for the prefixes.
function isVersionBypassed(path) {
  const p = String(path || '');
  return VERSION_BYPASS_PREFIXES.some((prefix) => p === prefix || p.startsWith(prefix));
}

module.exports = {
  MIN_APP_VERSION,
  REQUIRE_APP_VERSION,
  VERSION_BYPASS_PREFIXES,
  parseVersion,
  compareParsed,
  clientMustUpdate,
  isVersionBypassed,
};
