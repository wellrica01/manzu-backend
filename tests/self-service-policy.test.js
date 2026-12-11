const path = require('path');
const { analyzeAll } = require('../src/core/authz/policy-registry');
const { selfService } = require('../src/core/authz/self-service-route');

const rows = analyzeAll(path.join(__dirname, '..', 'src', 'routes'));
const adminAuth = rows.filter((r) => r.path.startsWith('/api/admin/auth'));

describe('self-service routes (A-03d)', () => {
  test('the tag requires a reason of at least eight characters and is visible on the middleware', () => {
    expect(() => selfService()).toThrow(TypeError);
    expect(() => selfService('short')).toThrow(TypeError);
    expect(selfService('Own account: any admin').policy).toEqual({ type: 'self-service', reason: 'Own account: any admin' });
  });

  test('the registry sees every admin-auth route with a declared policy', () => {
    expect(adminAuth.length).toBe(8);
    expect(adminAuth.filter((r) => !r.policy)).toEqual([]);
  });

  test('a self-service tag can NEVER stand in for authentication: every such route also has authenticateAdmin', () => {
    const selfRows = rows.filter((r) => r.policy && r.policy.type === 'self-service');
    expect(selfRows.map((r) => r.method + ' ' + r.path).sort()).toEqual([
      'GET /api/admin/auth/security',
      'POST /api/admin/auth/password',
      'POST /api/admin/auth/recovery-codes',
      'POST /api/admin/auth/step-up',
    ]);
    for (const r of selfRows) expect(r.chainNames).toContain('authenticateAdmin');
  });

  test('the two destructive self-service routes carry the T3 guard; the sign-in routes are public by design', () => {
    const find = (m, p) => adminAuth.find((r) => r.method === m && r.path === '/api/admin/auth' + p);
    expect(find('POST', '/password').chainNames).toContain('requireAdminStepUp');
    expect(find('POST', '/recovery-codes').chainNames).toContain('requireAdminStepUp');
    for (const p of ['/login', '/mfa', '/refresh', '/logout']) expect(find('POST', p).policy.type).toBe('public');
  });
});
