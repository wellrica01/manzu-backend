'use strict';
// tests/capability-catalogue-completeness.test.js
// V14 preflight: every capability that a route declares, or that the order
// dispatch helper can return, must be known to CAPABILITIES. Otherwise can()
// denies it for every role (see can.js:69), which on SEC_ENFORCE=enforce
// means the route is 403-for-everyone.
//
// This test caught the V13k-adjacent drift: banking.update, orders.progress,
// orders.handover, orders.decline, profile.edit.basic, self.devices, and
// team.devices.manage were all declared on routes but missing from
// CAPABILITIES, so those route groups were dark in enforce mode.

const { CAPABILITIES, ROLES, roleHasCapability } = require('../src/core/authz/capabilities');
const { analyzeAll } = require('../src/core/authz/policy-registry');
const { requiredCapabilitiesFor } = require('../src/domains/pharmacy/orders/order-capabilities');

const path = require('path');

const KNOWN = new Set(CAPABILITIES);
const ROUTES_DIR = path.join(__dirname, '..', 'src', 'routes');

describe('capability catalogue completeness', () => {
  test('every static route declaration names a known capability', () => {
    const walked = analyzeAll(ROUTES_DIR);
    const offenders = [];
    for (const r of walked) {
      if (!r.policy || r.policy.type !== 'capability' || !r.policy.capability) continue;
      if (!KNOWN.has(r.policy.capability)) {
        offenders.push(`${r.method} ${r.path} → '${r.policy.capability}'`);
      }
    }
    if (offenders.length) {
      throw new Error(
        'Route(s) declare a capability that is not in CAPABILITIES. can() denies unknown ' +
        'capabilities, so in SEC_ENFORCE=enforce these routes are 403 for every role:\n  ' +
        offenders.join('\n  ')
      );
    }
  });

  test('every capability requiredCapabilitiesFor can return is known', () => {
    // Exhaustive input space: every status the helper branches on, plus a
    // non-rx and an rx order. If the helper adds a new status/capability
    // in future, expand this fixture in the same commit.
    const nonRx = { paymentStatus: 'PAID', OrderItem: [] };
    const rx = { paymentStatus: 'PAID', OrderItem: [{ MedicationAvailability: { Medication: { prescriptionRequired: true } } }] };
    const unpaid = { paymentStatus: 'PENDING', OrderItem: [] };

    const outputs = new Set();
    for (const status of ['PROCESSING', 'SHIPPED', 'READY_FOR_PICKUP', 'DELIVERED', 'COMPLETED', 'CANCELLED']) {
      for (const o of [nonRx, rx, unpaid]) {
        for (const c of requiredCapabilitiesFor(status, o)) outputs.add(c);
      }
    }

    const unknown = [...outputs].filter((c) => !KNOWN.has(c));
    if (unknown.length) {
      throw new Error(
        'requiredCapabilitiesFor returns capability/ies not in CAPABILITIES. ' +
        'The order handler\'s capability check will deny them for every role:\n  ' +
        unknown.join('\n  ')
      );
    }
  });

  test('every role\'s capability set is a subset of CAPABILITIES', () => {
    for (const role of Object.values(ROLES)) {
      for (const cap of Object.keys(require('../src/core/authz/capabilities').ROLE_CAPABILITIES)) {
        // iterate via capabilitiesForRole to avoid depending on internal Set
      }
      const { capabilitiesForRole } = require('../src/core/authz/capabilities');
      for (const cap of capabilitiesForRole(role)) {
        if (!KNOWN.has(cap)) {
          throw new Error(`Role ${role} granted capability '${cap}' which is not in CAPABILITIES`);
        }
      }
    }
  });

  test('MANAGER can pass can() for the seven restored capabilities', () => {
    const { can } = require('../src/core/authz/can');
    const mgr = { type: 'pharmacy_user', id: 1, pharmacyId: 1, role: 'MANAGER' };
    for (const cap of ['banking.update', 'orders.progress', 'orders.handover', 'orders.decline', 'profile.edit.basic', 'self.devices', 'team.devices.manage']) {
      expect(can(mgr, cap)).toBe(true);
    }
  });

  test('STAFF can pass can() for orders.progress, orders.handover, orders.decline, self.devices', () => {
    const { can } = require('../src/core/authz/can');
    const staff = { type: 'pharmacy_user', id: 1, pharmacyId: 1, role: 'STAFF' };
    for (const cap of ['orders.progress', 'orders.handover', 'orders.decline', 'self.devices']) {
      expect(can(staff, cap)).toBe(true);
    }
    // STAFF must NOT hold the manager-only restored caps
    for (const cap of ['banking.update', 'profile.edit.basic', 'team.devices.manage']) {
      expect(can(staff, cap)).toBe(false);
    }
  });
});