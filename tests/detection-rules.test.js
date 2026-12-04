'use strict';

jest.mock('expo-server-sdk', () => ({
  Expo: class {
    static isExpoPushToken() { return true; }
    chunkPushNotifications(m) { return [m]; }
    sendPushNotificationsAsync() { return Promise.resolve([]); }
  },
}));

const { ACTIONS } = require('../src/core/audit/catalogue');
const { byId } = require('../src/core/detection/rules');

const NOW = new Date('2026-12-03T12:00:00Z');

function ctx(over = {}) {
  return {
    now: NOW,
    pharmacyId: 1,
    actor: { id: 7, role: 'MANAGER', label: 'Manager A' },
    settings: null,
    event: null,
    throttle: null,
    recentEvents: [],
    recentSales: [],
    recentAdjustments: [],
    ...over,
  };
}

function event(action, payload = {}, extra = {}) {
  return { action, occurredAt: NOW, actorId: '7', payload, ...extra };
}

describe('detection rules: fire / not-fire', () => {
  test('brute_force', () => {
    expect(byId.brute_force.evaluate(ctx({ throttle: { count: 7 } }))).toBeNull();
    const f = byId.brute_force.evaluate(ctx({ throttle: { count: 8, level: 0 } }));
    expect(f).not.toBeNull();
    expect(f.action).toBe(ACTIONS.DETECTION_BRUTE_FORCE);
  });

  test('credential_stuffing', () => {
    const nine = Array.from({ length: 9 }, (_, i) =>
      event(ACTIONS.AUTH_LOGIN_FAILED, { accountKey: `u${i}`, ipHash: 'ip-a' }));
    expect(byId.credential_stuffing.evaluate(ctx({ recentEvents: nine }))).toBeNull();
    const ten = nine.concat(event(ACTIONS.AUTH_LOGIN_FAILED, { accountKey: 'u9', ipHash: 'ip-a' }));
    const f = byId.credential_stuffing.evaluate(ctx({ recentEvents: ten }));
    expect(f).not.toBeNull();
    expect(f.action).toBe(ACTIONS.DETECTION_CREDENTIAL_STUFFING);
  });

  test('new_device', () => {
    expect(byId.new_device.evaluate(ctx())).toBeNull();
    const f = byId.new_device.evaluate(ctx({ event: event(ACTIONS.DEVICE_APPROVED, { deviceId: 'd1' }) }));
    expect(f).not.toBeNull();
    expect(f.action).toBe(ACTIONS.DETECTION_NEW_DEVICE);
  });

  test('refresh_reuse', () => {
    expect(byId.refresh_reuse.evaluate(ctx())).toBeNull();
    const f = byId.refresh_reuse.evaluate(ctx({ event: event(ACTIONS.SUSPICIOUS_TOKEN_REUSE) }));
    expect(f).not.toBeNull();
    expect(f.action).toBe(ACTIONS.DETECTION_REFRESH_REUSE);
  });

  test('off_hours', () => {
    expect(byId.off_hours.evaluate(ctx({ settings: { offHours: false } }))).toBeNull();
    const f = byId.off_hours.evaluate(ctx({ settings: { offHours: true, staffOpeningHoursOnly: true } }));
    expect(f).not.toBeNull();
    expect(f.detail.blocked).toBe(true);
  });

  test('void_discount_abuse', () => {
    const base = Array.from({ length: 25 }, (_, i) => ({ id: i, cashierId: 1, status: 'COMPLETED', createdAt: NOW }));
    expect(byId.void_discount_abuse.evaluate(ctx({ recentSales: base }))).toBeNull();
    const withVoids = base.map((s, i) => (i < 5 ? { ...s, status: 'VOIDED' } : s));
    const f = byId.void_discount_abuse.evaluate(ctx({ recentSales: withVoids }));
    expect(f).not.toBeNull();
    expect(f.action).toBe(ACTIONS.DETECTION_VOID_DISCOUNT_ABUSE);
  });

  test('stock_shrinkage inline', () => {
    expect(byId.stock_shrinkage.evaluate(ctx({
      settings: { adjustThresholdUnits: 20 },
      event: event(ACTIONS.INVENTORY_ADJUSTED, { delta: -5 }),
    }))).toBeNull();
    const f = byId.stock_shrinkage.evaluate(ctx({
      settings: { adjustThresholdUnits: 20 },
      event: event(ACTIONS.INVENTORY_ADJUSTED, { delta: -30 }),
    }));
    expect(f).not.toBeNull();
    expect(f.action).toBe(ACTIONS.DETECTION_STOCK_SHRINKAGE);
  });

  test('stock_shrinkage rollup', () => {
    const rows = [{ id: 1, userId: 7, delta: -60, reasonCode: 'DAMAGED', createdAt: NOW }];
    const f = byId.stock_shrinkage.evaluate(ctx({ settings: { adjustThresholdUnits: 10 }, recentAdjustments: rows }));
    expect(f).not.toBeNull();
    expect(f.detail.userId).toBe(7);
  });

  test('price_manipulation', () => {
    expect(byId.price_manipulation.evaluate(ctx({
      event: event(ACTIONS.INVENTORY_PRICE_CHANGED, { medicationId: 3, oldPrice: 100, newPrice: 110 }),
    }))).toBeNull();
    const f = byId.price_manipulation.evaluate(ctx({
      settings: { priceChangeCapPct: 30 },
      event: event(ACTIONS.INVENTORY_PRICE_CHANGED, { medicationId: 3, oldPrice: 100, newPrice: 200 }),
    }));
    expect(f).not.toBeNull();
    expect(f.action).toBe(ACTIONS.DETECTION_PRICE_MANIPULATION);
  });

  test('price_manipulation to zero', () => {
    const f = byId.price_manipulation.evaluate(ctx({
      event: event(ACTIONS.INVENTORY_PRICE_CHANGED, { medicationId: 3, oldPrice: 100, newPrice: 0 }),
    }));
    expect(f).not.toBeNull();
  });

  test('bulk_cancellation', () => {
    const four = Array.from({ length: 4 }, (_, i) => event(ACTIONS.ORDER_CANCELLED, {}, { actorId: String(i) }));
    expect(byId.bulk_cancellation.evaluate(ctx({ recentEvents: four }))).toBeNull();
    const five = four.concat(event(ACTIONS.PHARMACY_ORDER_REJECTED));
    const f = byId.bulk_cancellation.evaluate(ctx({ recentEvents: five }));
    expect(f).not.toBeNull();
    expect(f.action).toBe(ACTIONS.DETECTION_BULK_CANCELLATION);
  });

  test('privilege_probing', () => {
    expect(byId.privilege_probing.evaluate(ctx({
      event: event(ACTIONS.CAPABILITY_DENIED),
      throttle: { count: 2, level: 0 },
    }))).toBeNull();
    const f = byId.privilege_probing.evaluate(ctx({
      event: event(ACTIONS.CAPABILITY_DENIED),
      throttle: { count: 10, level: 0 },
    }));
    expect(f).not.toBeNull();
    expect(f.detail.revoke).toBe(true);
  });

  test('sale_integrity', () => {
    expect(byId.sale_integrity.evaluate(ctx())).toBeNull();
    const f = byId.sale_integrity.evaluate(ctx({ event: event(ACTIONS.POS_TOTAL_MISMATCH, { medicationCount: 2 }) }));
    expect(f).not.toBeNull();
    expect(f.action).toBe(ACTIONS.DETECTION_SALE_INTEGRITY);
  });

  test('money_sensitive', () => {
    expect(byId.money_sensitive.evaluate(ctx({ event: event(ACTIONS.ORDER_CREATED) }))).toBeNull();
    const f = byId.money_sensitive.evaluate(ctx({ event: event(ACTIONS.BANK_CHANGE_REQUESTED) }));
    expect(f).not.toBeNull();
    expect(f.action).toBe(ACTIONS.DETECTION_MONEY_SENSITIVE);
  });

  test('dormant_wakeup', () => {
    expect(byId.dormant_wakeup.evaluate(ctx({
      event: event(ACTIONS.AUTH_LOGIN, { inactiveDays: 10 }),
    }))).toBeNull();
    const f = byId.dormant_wakeup.evaluate(ctx({
      event: event(ACTIONS.AUTH_LOGIN, { inactiveDays: 61 }),
    }));
    expect(f).not.toBeNull();
  });

  test('payout_risk', () => {
    expect(byId.payout_risk.evaluate(ctx({
      event: event(ACTIONS.PAYOUT_INITIATED, { bankChangePending: false }),
    }))).toBeNull();
    const f = byId.payout_risk.evaluate(ctx({
      event: event(ACTIONS.PAYOUT_INITIATED, { bankChangePending: true }),
    }));
    expect(f).not.toBeNull();
    expect(f.action).toBe(ACTIONS.DETECTION_PAYOUT_RISK);
  });

  test('contact_harvesting', () => {
    const thirty = Array.from({ length: 30 }, () => event(ACTIONS.ORDER_CONTACT_REVEALED));
    expect(byId.contact_harvesting.evaluate(ctx({ recentEvents: thirty }))).toBeNull();
    const thirtyOne = thirty.concat(event(ACTIONS.ORDER_CONTACT_REVEALED));
    const f = byId.contact_harvesting.evaluate(ctx({ recentEvents: thirtyOne }));
    expect(f).not.toBeNull();
  });
});