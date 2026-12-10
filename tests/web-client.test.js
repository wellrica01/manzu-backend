// P-17: the web portal is a reduced client.
const {
  WEB_CAPABILITIES,
  clientFromHeader,
  isWebRouteAllowed,
  capabilitiesForClient,
} = require('../src/core/authz/web-client');
const { can } = require('../src/core/authz/can');
const { ROLE_CAPABILITIES, CAPABILITIES } = require('../src/core/authz/capabilities');

const manager = { type: 'pharmacy_user', id: 1, pharmacyId: 7, role: 'MANAGER' };
const webManager = { ...manager, client: 'web' };

describe('clientFromHeader', () => {
  it('is web only for an exact "web" (any case, trimmed); everything else is mobile', () => {
    expect(clientFromHeader('web')).toBe('web');
    expect(clientFromHeader(' WEB ')).toBe('web');
    for (const v of [undefined, '', 'mobile', 'webx', 'admin', 5, null]) expect(clientFromHeader(v)).toBe('mobile');
  });
});

describe('can() with a web token', () => {
  it('still allows what the web is for', () => {
    for (const cap of ['orders.view', 'orders.progress', 'inventory.view', 'inventory.receive', 'sales.lookup']) {
      expect(can(webManager, cap)).toBe(true);
    }
  });
  it('refuses a manager everything that is money, team or bank', () => {
    const denied = [
      'banking.view', 'banking.manage', 'banking.update', 'banking.verify', 'payouts.view',
      'team.view', 'team.manage', 'team.invite', 'team.role.change', 'team.pin.reset', 'team.suspend',
      'sales.export', 'sales.view.all', 'dashboard.revenue', 'analytics.view',
      'inventory.price.edit', 'inventory.stock.adjust', 'pos.void', 'pos.refund', 'pos.sell', 'settings.edit', 'activity.export',
    ];
    for (const cap of denied) {
      expect(can(manager, cap)).toBe(true); // the same manager on mobile can
      expect(can(webManager, cap)).toBe(false);
    }
  });
  it('never gives the web more than the role has', () => {
    const staff = { type: 'pharmacy_user', id: 2, pharmacyId: 7, role: 'STAFF', client: 'web' };
    for (const cap of WEB_CAPABILITIES) {
      if (!ROLE_CAPABILITIES.STAFF.has(cap)) expect(can(staff, cap)).toBe(false);
    }
  });
  it('only lists capabilities that exist', () => {
    for (const cap of WEB_CAPABILITIES) expect(CAPABILITIES).toContain(cap);
  });
});

describe('capabilitiesForClient', () => {
  it('narrows for web and leaves mobile alone', () => {
    const all = ['orders.view', 'banking.view', 'team.view', 'inventory.view'];
    expect(capabilitiesForClient(all, 'web')).toEqual(['orders.view', 'inventory.view']);
    expect(capabilitiesForClient(all, 'mobile')).toEqual(all);
    expect(capabilitiesForClient(all, undefined)).toEqual(all);
    expect(capabilitiesForClient(null, 'web')).toEqual([]);
  });
});

describe('isWebRouteAllowed (deny by default)', () => {
  it('allows the routes the web portal needs', () => {
    const ok = [
      ['GET', '/api/pharmacy/orders?status=PAID&page=1'],
      ['GET', '/api/pharmacy/orders/12'],
      ['PATCH', '/api/pharmacy/orders/12'],
      ['GET', '/api/pharmacy/medications'],
      ['POST', '/api/pharmacy/medications/5/receive'],
      ['GET', '/api/pharmacy/sales/lookup?q=abc'],
      ['GET', '/api/pharmacy/dashboard'],
      ['GET', '/api/auth/me'],
      ['POST', '/api/auth/logout'],
    ];
    for (const [m, p] of ok) expect([m, p, isWebRouteAllowed(m, p)]).toEqual([m, p, true]);
  });
  it('refuses bank, team, export, revenue and write routes', () => {
    const no = [
      ['GET', '/api/pharmacy/banking/status'], ['POST', '/api/pharmacy/banking/setup'], ['PUT', '/api/pharmacy/banking/update'],
      ['GET', '/api/pharmacy/payouts/summary'], ['GET', '/api/pharmacy/earnings/analytics?period=7d'],
      ['GET', '/api/pharmacy/users'], ['POST', '/api/auth/users'], ['POST', '/api/auth/manager/transfer'],
      ['GET', '/api/pharmacy/sales/export'], ['GET', '/api/pharmacy/sales'], ['GET', '/api/pharmacy/analytics'],
      ['PATCH', '/api/pharmacy/orders/bulk'], ['POST', '/api/pharmacy/orders/12/reveal-contact'],
      ['PATCH', '/api/pharmacy/medications/5'], ['DELETE', '/api/pharmacy/medications/5'], ['POST', '/api/pharmacy/medications/5/adjust'],
      ['POST', '/api/pharmacy/sales'], ['POST', '/api/pharmacy/sales/3/void'], ['POST', '/api/pharmacy/sales/3/refund'],
      ['GET', '/api/pharmacy/settings'], ['POST', '/api/auth/step-up'], ['POST', '/api/pharmacy/push-tokens'],
      ['DELETE', '/api/pharmacy/orders/12'], ['GET', '/api/pharmacy/orders/12/../banking/status'], ['GET', '/'],
    ];
    for (const [m, p] of no) expect([m, p, isWebRouteAllowed(m, p)]).toEqual([m, p, false]);
  });
});
