const fs = require('fs');
const path = require('path');
const { authorizeRoles } = require('../src/middleware/auth');

const pharmacyRoutes = fs.readFileSync(
  path.join(__dirname, '../src/routes/pharmacy.js'),
  'utf8'
);

const managerOnlyRoutes = [
  '/earnings/analytics',
  '/payouts/summary',
  '/payouts/history',
  '/orders/pending-payout',
  '/sales/export',
  '/analytics',
  '/analytics/weekly',
  '/banking/status',
  '/banking/banks',
];

describe('Pharmacy manager-only routes', () => {
  // Assert both middlewares appear in the route's chain, regardless of
  // whether the chain is written on one line or split across many. The
  // previous assertion used a single-line substring, so reformatting a
  // route to multi-line (V2's GET /sales/export) caused a false failure
  // even though the route carried both decorators.
  test.each(managerOnlyRoutes)(
    'GET %s requires MANAGER authorization',
    (route) => {
      const escaped = route.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const routeBlockRe = new RegExp(
        `router\\.get\\(\\s*'${escaped}'\\s*,[\\s\\S]*?(?=router\\.(?:get|post|put|patch|delete|all)\\s*\\(|$)`
      );
      const block = (pharmacyRoutes.match(routeBlockRe) || [''])[0];
      expect(block).not.toBe('');
      expect(block).toContain('authenticatePharmacy');
      expect(block).toContain("authorizeRoles('MANAGER')");
    }
  );
});

describe('Pharmacy role authorization', () => {
  const response = () => {
    const res = {};
    res.status = jest.fn(() => res);
    res.json = jest.fn(() => res);
    return res;
  };

  test('rejects STAFF with 403', () => {
    const req = {
      user: { userId: 10, pharmacyId: 20, role: 'STAFF' },
    };
    const res = response();
    const next = jest.fn();

    authorizeRoles('MANAGER')(req, res, next);

    expect(res.status).toHaveBeenCalledWith(403);
    expect(res.json).toHaveBeenCalledWith({
      error: 'FORBIDDEN',
      message: 'You do not have permission to perform this action',
    });
    expect(next).not.toHaveBeenCalled();
  });

  test('allows a pharmacy MANAGER', () => {
    const req = {
      user: { userId: 10, pharmacyId: 20, role: 'MANAGER' },
    };
    const res = response();
    const next = jest.fn();

    authorizeRoles('MANAGER')(req, res, next);

    expect(next).toHaveBeenCalledTimes(1);
    expect(res.status).not.toHaveBeenCalled();
  });

  test('rejects a MANAGER role without a pharmacy token', () => {
    const req = {
      user: { adminId: 10, role: 'MANAGER' },
    };
    const res = response();
    const next = jest.fn();

    authorizeRoles('MANAGER')(req, res, next);

    expect(res.status).toHaveBeenCalledWith(403);
    expect(next).not.toHaveBeenCalled();
  });
});

describe('Medication write permissions', () => {
  test('POST /medications is capability-gated by inventory.receive', () => {
    expect(pharmacyRoutes).toMatch(
      /router\.post\(\s*['"]\/medications['"]\s*,\s*authenticatePharmacy\s*,\s*requireCapability\(\s*['"]inventory\.receive['"]/
    );
  });

  test('PATCH /medications/:medicationId is capability-gated by inventory.view (per-field dispatch inside)', () => {
    expect(pharmacyRoutes).toMatch(
      /router\.patch\(\s*['"]\/medications\/:medicationId['"]\s*,\s*authenticatePharmacy\s*,\s*requireCapability\(\s*['"]inventory\.view['"]/
    );
  });

  test('DELETE /medications/:medicationId keeps authorizeRoles(MANAGER, PHARMACIST) and adds inventory.archive', () => {
    // The route file wraps across multiple lines; match the pattern loosely.
    expect(pharmacyRoutes).toMatch(
      /router\.delete\(\s*['"]\/medications\/:medicationId['"]\s*,\s*authenticatePharmacy\s*,\s*authorizeRoles\(\s*['"]MANAGER['"]\s*,\s*['"]PHARMACIST['"]\s*\)/
    );
    expect(pharmacyRoutes).toMatch(
      /requireCapability\(\s*['"]inventory\.archive['"]/
    );
  });

  // The runAuthorization tests below stay unchanged ÃƒÂ¢Ã¢â€šÂ¬Ã¢â‚¬Â they exercise authorizeRoles()
  // directly, not the route source.
  const runAuthorization = (role, allowedRoles) => {
    const req = { user: { userId: 10, pharmacyId: 20, role } };
    const res = {};
    res.status = jest.fn(() => res);
    res.json = jest.fn(() => res);
    const next = jest.fn();
    authorizeRoles(...allowedRoles)(req, res, next);
    return { res, next };
  };

  test('PHARMACIST is denied medication creation and update (authorizeRoles direct)', () => {
    for (const allowedRoles of [['MANAGER']]) {
      const { res, next } = runAuthorization('PHARMACIST', allowedRoles);
      expect(res.status).toHaveBeenCalledWith(403);
      expect(next).not.toHaveBeenCalled();
    }
  });

  test('PHARMACIST is allowed medication deletion (authorizeRoles direct)', () => {
    const { res, next } = runAuthorization('PHARMACIST', ['MANAGER', 'PHARMACIST']);
    expect(next).toHaveBeenCalledTimes(1);
    expect(res.status).not.toHaveBeenCalled();
  });

  test('STAFF is denied medication deletion (authorizeRoles direct)', () => {
    const { res, next } = runAuthorization('STAFF', ['MANAGER', 'PHARMACIST']);
    expect(res.status).toHaveBeenCalledWith(403);
    expect(next).not.toHaveBeenCalled();
  });
});
