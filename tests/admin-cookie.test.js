const cookie = require('../src/domains/auth/admin/admin-cookie');
const { adminIsIdle, IDLE_MS } = require('../src/domains/auth/admin/admin-idle');

function fakeRes() {
  const headers = [];
  return { headers, append: (name, value) => headers.push([name, value]) };
}

describe('refresh cookie', () => {
  const OLD = { ...process.env };
  afterEach(() => { process.env = { ...OLD }; });

  test('is HttpOnly, SameSite=Strict, path-scoped, with an 8 hour life by default', () => {
    delete process.env.ADMIN_COOKIE_SECURE;
    process.env.NODE_ENV = 'test';
    const res = fakeRes();
    cookie.setRefreshCookie(res, 'abc.def');
    const value = res.headers[0][1];
    expect(res.headers[0][0]).toBe('Set-Cookie');
    expect(value).toMatch(/^manzu_admin_rt=abc\.def;/);
    expect(value).toContain('Path=/api/admin/auth');
    expect(value).toContain('HttpOnly');
    expect(value).toContain('SameSite=Strict');
    expect(value).toContain('Max-Age=28800');
    expect(value).not.toContain('Secure');
  });

  test('is Secure in production', () => {
    process.env.NODE_ENV = 'production';
    const res = fakeRes();
    cookie.setRefreshCookie(res, 'x');
    expect(res.headers[0][1]).toContain('Secure');
  });

  test('clearing expires it immediately', () => {
    const res = fakeRes();
    cookie.clearRefreshCookie(res);
    expect(res.headers[0][1]).toContain('Max-Age=0');
    expect(res.headers[0][1]).toContain('Expires=Thu, 01 Jan 1970');
  });

  test('reads only its own cookie from a mixed header and survives garbage', () => {
    expect(cookie.readRefreshCookie({ headers: { cookie: 'a=1; manzu_admin_rt=tok%2Bx; b=2' } })).toBe('tok+x');
    expect(cookie.readRefreshCookie({ headers: { cookie: 'other=1' } })).toBeNull();
    expect(cookie.readRefreshCookie({ headers: {} })).toBeNull();
    expect(cookie.readRefreshCookie({ headers: { cookie: 'manzu_admin_rt=%E0%A4%A' } })).toBeNull();
    expect(cookie.readRefreshCookie({ headers: { cookie: 'manzu_admin_rt=' } })).toBeNull();
  });

  test('request meta truncates and never throws on missing headers', () => {
    const meta = cookie.requestMeta({ headers: { 'user-agent': 'x'.repeat(500), 'x-device-id': 'd'.repeat(200) }, ip: '9.9.9.9' });
    expect(meta.deviceInfo).toHaveLength(200);
    expect(meta.deviceId).toHaveLength(64);
    expect(cookie.requestMeta({ headers: {} })).toEqual({ deviceInfo: 'Unknown device', deviceId: null, ip: null });
  });
});

describe('idle helper', () => {
  const now = Date.parse('2026-12-10T09:00:00Z');
  test('idle after 15 minutes, active inside it, unknown is not idle', () => {
    expect(adminIsIdle(new Date(now - IDLE_MS - 1000), now)).toBe(true);
    expect(adminIsIdle(new Date(now - IDLE_MS + 1000), now)).toBe(false);
    expect(adminIsIdle(null, now)).toBe(false);
    expect(adminIsIdle('not a date', now)).toBe(false);
  });
});