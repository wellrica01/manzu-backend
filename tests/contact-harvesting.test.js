'use strict';

jest.mock('expo-server-sdk', () => ({
  Expo: class {
    static isExpoPushToken() { return true; }
    chunkPushNotifications(m) { return [m]; }
    sendPushNotificationsAsync() { return Promise.resolve([]); }
  },
}));

const { byId } = require('../src/core/detection/rules');
const { ACTIONS } = require('../src/core/audit/catalogue');

const NOW = new Date();

function ctx(events) {
  return {
    now: NOW,
    pharmacyId: 1,
    actor: { id: 7, role: 'PHARMACIST', label: 'user:7' },
    settings: null,
    event: null,
    throttle: null,
    recentEvents: events.map(e => ({ action: e, occurredAt: NOW, actorId: '7', payload: {} })),
    recentSales: [],
    recentAdjustments: [],
  };
}

test('30 reveals in an hour do not fire', () => {
  expect(byId.contact_harvesting.evaluate(ctx(Array(30).fill(ACTIONS.ORDER_CONTACT_REVEALED)))).toBeNull();
});

test('31 reveals in an hour fire', () => {
  const f = byId.contact_harvesting.evaluate(ctx(Array(31).fill(ACTIONS.ORDER_CONTACT_REVEALED)));
  expect(f).not.toBeNull();
  expect(f.action).toBe(ACTIONS.DETECTION_CONTACT_HARVESTING);
  expect(f.detail.count).toBe(31);
});