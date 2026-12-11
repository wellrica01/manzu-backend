const { hashPayload, hashRequest, canonicalize, normalizePath } = require('../src/core/authz/payload-hash');

describe('step-up payload hash (A-03d)', () => {
  const base = { method: 'POST', path: '/api/admin/auth/password', body: { newPassword: 'x', a: { z: 1, b: 2 } } };

  test('is a stable sha-256 hex', () => {
    expect(hashPayload(base)).toMatch(/^[0-9a-f]{64}$/);
    expect(hashPayload(base)).toBe(hashPayload({ ...base }));
  });

  test('key order, method case, query string and trailing slash do not change it', () => {
    const same = hashPayload({ method: 'post', path: '/api/admin/auth/password/?x=1#y', body: { a: { b: 2, z: 1 }, newPassword: 'x' } });
    expect(same).toBe(hashPayload(base));
  });

  test('any change to method, path or any body value changes it', () => {
    const h = hashPayload(base);
    expect(hashPayload({ ...base, method: 'PUT' })).not.toBe(h);
    expect(hashPayload({ ...base, path: '/api/admin/auth/recovery-codes' })).not.toBe(h);
    expect(hashPayload({ ...base, body: { ...base.body, newPassword: 'y' } })).not.toBe(h);
    expect(hashPayload({ ...base, body: { ...base.body, extra: 1 } })).not.toBe(h);
    expect(hashPayload({ ...base, body: { newPassword: 'x', a: { z: 1, b: 3 } } })).not.toBe(h);
  });

  test('a missing body and an empty body hash the same; arrays keep their order', () => {
    expect(hashPayload({ method: 'POST', path: '/p' })).toBe(hashPayload({ method: 'POST', path: '/p', body: {} }));
    expect(hashPayload({ method: 'POST', path: '/p', body: { l: [1, 2] } })).not.toBe(hashPayload({ method: 'POST', path: '/p', body: { l: [2, 1] } }));
  });

  test('hashRequest reads baseUrl + path + body from an Express request', () => {
    const req = { method: 'POST', baseUrl: '/api/admin/auth', path: '/password', body: base.body };
    expect(hashRequest(req)).toBe(hashPayload(base));
  });

  test('helpers', () => {
    expect(canonicalize({ b: 1, a: undefined, c: [{ y: 1, x: 2 }] })).toEqual({ b: 1, c: [{ x: 2, y: 1 }] });
    expect(normalizePath('/a/b/?q=1')).toBe('/a/b');
    expect(normalizePath('/')).toBe('/');
  });
});
