// src/core/authz/capabilities.js
// Role -> capability map. Doc 1 S4.1. Deny by default: a role with no entry
// has no capabilities. Unknown roles (OWNER, ADMIN in PharmacyUserRole) are
// deliberately absent - those are frozen and rejected by validation per the
// doc; if any row still carries them, they resolve to zero capabilities.
//
// This is the v1 pharmacy map. Doc 2 (P-01 capability matrix) will refine it;
// D-2 (TECHNICIAN semantics) and D-3 (managers per pharmacy) are still open.
// The admin map belongs to Doc 3 and is not seeded here.
//
// Naming: <domain>.<verb>[.<sub>]. Never a route name; always an ability.

const ROLES = Object.freeze({
  STAFF: 'STAFF',
  TECHNICIAN: 'TECHNICIAN',
  PHARMACIST: 'PHARMACIST',
  MANAGER: 'MANAGER',
});

// Every capability the pharmacy domain recognises. Anything not here is
// unknown and will be denied - that is intentional, so a typo in a route
// declaration fails closed rather than opening up.
const CAPABILITIES = Object.freeze([
  // Dashboard and analytics
  'dashboard.view',
  'dashboard.ops',
  'dashboard.revenue',
  'analytics.view',

  // Orders
  'orders.view',
  'orders.accept',
  'orders.reject',
  'orders.progress',
  'orders.handover',
  'orders.decline',
  'orders.cancel',
  'orders.bulk',
  'orders.contact.reveal',

  // Inventory
  'inventory.view',
  'inventory.edit',
  'inventory.archive',
  'inventory.price.edit',
  'inventory.stock.adjust',
  'inventory.receive',
  'inventory.adjust',

  // Sales and earnings
  'sales.export',
  'payouts.view',
  'sales.view.own',
  'sales.view.all',
  
  // POS (P-09)
  'pos.sell',
  'pos.sell.rx',
  'pos.discount',
  'pos.void',
  'pos.refund',
  'pos.shift',
  'sales.lookup',

  // Banking
  'banking.view',
  'banking.manage',
  'banking.verify',
  'banking.update',

  // Prescriptions
  'prescription.view',
  'prescription.verify',

  // Team
  'team.view',
  'team.manage',
  'team.invite',
  'team.role.change',
  'team.suspend',
  'team.pin.reset',
  'team.devices.manage',
  'settings.edit',
  'team.unlock',

  // Operating hours
  'hours.view',
  'hours.edit',

  // Profile
  'profile.view',
  'profile.logo',
  'profile.edit.basic',

  // Self
  'self.prefs',
  'self.devices',
  'self.pin.change',

  // Activity feed and security overview (P-11)
  'activity.view',
  'activity.export',
  'self.activity',
  'self.report',
  
]);

const ROLE_CAPABILITIES = Object.freeze({
  [ROLES.STAFF]: Object.freeze(new Set([
    'dashboard.view',
    'dashboard.ops',
    'orders.view',
    'pos.sell',
    'inventory.view',
    'sales.view.own',
    'sales.export',
    'profile.view',
    'profile.logo',
    'hours.view',
    'self.prefs',
    'self.pin.change',
    'self.activity', 
    'self.report',
    'orders.progress',
    'orders.handover',
    'orders.decline',
    'self.devices',
  ])),
  [ROLES.TECHNICIAN]: Object.freeze(new Set([
    // TECHNICIAN
    'dashboard.view',
    'dashboard.ops',    
    'orders.view',
    'pos.sell',
    'inventory.view',
    'sales.view.own',
    'sales.export',
    'profile.view',
    'profile.logo',
    'hours.view',
    'self.prefs',
    'self.pin.change',
    'inventory.edit',
    'inventory.stock.adjust',
    'inventory.receive',
    'self.activity', 
    'self.report',
    'orders.progress',
    'orders.handover',
    'orders.decline',
    'self.devices',
  ])),
  [ROLES.PHARMACIST]: Object.freeze(new Set([
    'dashboard.view',
    'dashboard.ops',  
    'orders.view',
    'pos.sell',
    'inventory.view',
    'sales.view.own',
    'sales.export',
    'profile.view',
    'profile.logo',
    'hours.view',
    'self.prefs',
    'self.pin.change',
    'inventory.edit',
    'inventory.stock.adjust',
    'inventory.receive',
    'inventory.adjust',
    'inventory.archive',
    'prescription.view',
    'prescription.verify',
    'self.activity',
    'self.report',
    'orders.progress',
    'orders.handover',
    'orders.decline',
    'self.devices',
    'orders.contact.reveal',
    'pos.sell.rx',
    'pos.discount',
  ])),
  [ROLES.MANAGER]: Object.freeze(new Set([
    // Full pharmacy set
    'dashboard.view',
    'dashboard.ops',
    'dashboard.revenue',
    'analytics.view',
    'orders.view',
    'pos.sell',
    'orders.accept',
    'orders.reject',
    'orders.cancel',
    'orders.bulk',
    'inventory.view',
    'inventory.edit',
    'inventory.archive',
    'inventory.price.edit',
    'inventory.stock.adjust',
    'inventory.receive',
    'inventory.adjust',
    'sales.view.own',
    'sales.export',
    'payouts.view',
    'sales.view.all',
    'banking.view',
    'banking.manage',
    'banking.verify',
    'prescription.view',
    'prescription.verify',
    'team.view',
    'team.manage',
    'team.invite',
    'team.role.change',
    'team.suspend',
    'team.pin.reset',
    'settings.edit',
    'profile.view',
    'profile.logo',
    'hours.view',
    'self.prefs',
    'self.pin.change',
    'hours.edit',
    'self.activity', 
    'self.report', 
    'activity.view', 
    'activity.export', 
    'team.unlock',
    'orders.contact.reveal',
    'pos.sell.rx',
    'pos.discount',
    'orders.progress',
    'orders.handover',
    'orders.decline',
    'self.devices',
    'team.devices.manage',
    'profile.edit.basic',
    'banking.update',
    'pos.shift',
    'sales.lookup',
    'pos.void',
    'pos.refund',
  ])),
});

function knownCapability(capability) {
  return CAPABILITIES.includes(capability);
}

function roleHasCapability(role, capability) {
  const set = ROLE_CAPABILITIES[role];
  return Boolean(set && set.has(capability));
}

function capabilitiesForRole(role) {
  const set = ROLE_CAPABILITIES[role];
  return set ? [...set] : [];
}

module.exports = {
  ROLES,
  CAPABILITIES,
  ROLE_CAPABILITIES,
  knownCapability,
  roleHasCapability,
  capabilitiesForRole,
};
