// tests/client-version.test.js
// V10 (Doc 1 F7): the client version gate. Behaviour is tested on the pure
// helpers (parseVersion, compareParsed, clientMustUpdate, isVersionBypassed);
// wiring is asserted on the source of request-id.js (the middleware cannot be
// `require`d under Jest because it loads actor-context, which loads prisma).

const fs = require('fs');
const path = require('path');

const {
  parseVersion,
  compareParsed,
  clientMustUpdate,
  isVersionBypassed,
  VERSION_BYPASS_PREFIXES,
} = require('../src/middleware/client-version');

describe('parseVersion', () => {
  test('parses simple semver', () => {
    expect(parseVersion('1.2.3')).toEqual([1, 2, 3]);
  });
  test('pads missing segments', () => {
    expect(parseVersion('1.2')).toEqual([1, 2, 0]);
    expect(parseVersion('1')).toEqual([1, 0, 0]);
  });
  test('truncates pre-release suffix', () => {
    expect(parseVersion('1.2.3-beta.1')).toEqual([1, 2, 3]);
  });
  test('rejects garbage', () => {
    expect(parseVersion('garbage version!')).toBeNull();
    expect(parseVersion('')).toBeNull();
    expect(parseVersion(null)).toBeNull();
    expect(parseVersion(123)).toBeNull();
  });
});

describe('compareParsed', () => {
  test('equal', () => expect(compareParsed([1, 2, 3], [1, 2, 3])).toBe(0));
  test('less', () => expect(compareParsed([1, 2, 3], [1, 2, 4])).toBe(-1));
  test('greater', () => expect(compareParsed([2, 0, 0], [1, 99, 99])).toBe(1));
  test('major dominates', () => expect(compareParsed([1, 99, 99], [2, 0, 0])).toBe(-1));
});

describe('clientMustUpdate', () => {
  test('below min: true', () => {
    expect(clientMustUpdate('1.1.0', '1.2.0')).toBe(true);
  });
  test('at min: false', () => {
    expect(clientMustUpdate('1.2.0', '1.2.0')).toBe(false);
  });
  test('above min: false', () => {
    expect(clientMustUpdate('1.3.0', '1.2.0')).toBe(false);
  });
  test('min 0.0.0 (default): always false', () => {
    expect(clientMustUpdate('0.0.0', '0.0.0')).toBe(false);
    expect(clientMustUpdate('1.0.0', '0.0.0')).toBe(false);
  });
  test('absent appVersion (with REQUIRE_APP_VERSION unset): false', () => {
    // REQUIRE_APP_VERSION is a module-level const read at require time; in
    // the test env it is not set, so this path allows.
    expect(clientMustUpdate(null, '1.2.0')).toBe(false);
  });
  test('unparseable appVersion: false (same as absent)', () => {
    expect(clientMustUpdate('not a version', '1.2.0')).toBe(false);
  });
});

describe('isVersionBypassed', () => {
  test('/health is bypassed', () => {
    expect(isVersionBypassed('/health')).toBe(true);
  });
  test('/api/auth/* is bypassed', () => {
    expect(isVersionBypassed('/api/auth/login')).toBe(true);
    expect(isVersionBypassed('/api/auth/me')).toBe(true);
    expect(isVersionBypassed('/api/auth/refresh')).toBe(true);
    expect(isVersionBypassed('/api/auth/')).toBe(true);
  });
  test('/api/pharmacy/* is NOT bypassed', () => {
    expect(isVersionBypassed('/api/pharmacy/dashboard')).toBe(false);
    expect(isVersionBypassed('/api/pharmacy/sales')).toBe(false);
  });
  test('empty path: not bypassed', () => {
    expect(isVersionBypassed('')).toBe(false);
  });
  test('the bypass list is exactly /health and /api/auth/', () => {
    expect(VERSION_BYPASS_PREFIXES).toEqual(['/health', '/api/auth/']);
  });
});

describe('request-id.js wiring (V10 static)', () => {
  const src = fs.readFileSync(
    path.join(__dirname, '..', 'src', 'middleware', 'request-id.js'),
    'utf8'
  );

  test('imports clientMustUpdate and isVersionBypassed', () => {
    expect(src).toContain('clientMustUpdate');
    expect(src).toContain('isVersionBypassed');
  });

  test('emits X-Min-App-Version on the response', () => {
    expect(src).toMatch(/setHeader\(\s*['"]X-Min-App-Version['"]/);
  });

  test('reads X-App-Version from the request', () => {
    expect(src).toContain("'x-app-version'");
  });

  test('refuses with APP_UPDATE_REQUIRED on gated routes', () => {
    expect(src).toContain('APP_UPDATE_REQUIRED');
    expect(src).toMatch(/clientMustUpdate/);
    expect(src).toMatch(/isVersionBypassed/);
  });
});