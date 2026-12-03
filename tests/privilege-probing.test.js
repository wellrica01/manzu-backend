'use strict';

jest.mock('expo-server-sdk', () => ({
  Expo: class {
    static isExpoPushToken() { return true; }
    chunkPushNotifications(m) { return [m]; }
    sendPushNotificationsAsync() { return Promise.resolve([]); }
  },
}));

jest.mock('../src/core/throttle', () => {
  const state = new Map();
  return {
    hit: jest.fn(async ({ key, windowMs, max }) => {
      const now = Date.now();
      const rec = state.get(key) || { count: 0, start: now, level: 0 };
      if (now - rec.start > windowMs) { rec.count = 0; rec.start = now; }
      rec.count += 1;
      if (rec.count > max) rec.level += 1;
      state.set(key, rec);
      return { allowed: rec.count <= max, retryAfterMs: 0, count: rec.count, level: rec.level };
    }),
    reset: jest.fn(async () => {}),
    __state: state,
  };
});

jest.mock('../src/core/audit/security-event', () => ({
  record: jest.fn(async () => ({})),
}));

jest.mock('../src/core/detection/evaluator', () => ({
  evaluateInline: jest.fn(async () => []),
}));

jest.mock('../src/domains/pharmacy/detection/alert.service', () => ({
  deliver: jest.fn(async () => {}),
}));

jest.mock('../src/core/context/actor-context', () => ({ currentActor: () => null }));

const throttleMock = require('../src/core/throttle');
const securityMock = require('../src/core/audit/security-event');
const evaluatorMock = require('../src/core/detection/evaluator');
const alertMock = require('../src/domains/pharmacy/detection/alert.service');

const { requireCapability } = require('../src/core/authz/require-capability');

function mkReq(user) {
  return { user, headers: {}, method: 'GET', path: '/x' };
}
function mkRes() {
  const res = {};
  res.status = jest.fn(() => res);
  res.json = jest.fn(() => res);
  return res;
}

const USER = { userId: 7, pharmacyId: 1, role: 'STAFF' };

beforeEach(() => {
  jest.clearAllMocks();
  process.env.SEC_ENFORCE = 'enforce';
  evaluatorMock.evaluateInline.mockResolvedValue([]);
  throttleMock.__state.clear();
});

test('below 3 denials: no detection call', async () => {
  evaluatorMock.evaluateInline.mockImplementation(async (ids, ctx) => {
    // prove the rule is handed the throttle result
    expect(ctx.throttle.count).toBeGreaterThan(0);
    return ctx.throttle.count >= 3
      ? [{ ruleId: 'privilege_probing', action: 'security.detection.privilege_probing', severity: 'warning', summary: 'x', detail: {} }]
      : [];
  });

  const mw = requireCapability('inventory.price.edit');
  for (let i = 0; i < 2; i++) {
    const res = mkRes();
    await mw(mkReq(USER), res, jest.fn());
    expect(res.status).toHaveBeenCalledWith(403);
  }
  expect(alertMock.deliver).not.toHaveBeenCalled();
});

test('3 denials: one warning delivered', async () => {
  evaluatorMock.evaluateInline.mockImplementation(async (ids, ctx) => (
    ctx.throttle.count >= 3
      ? [{ ruleId: 'privilege_probing', action: 'security.detection.privilege_probing', severity: 'warning', summary: 'x', detail: { revoke: false } }]
      : []
  ));

  const mw = requireCapability('inventory.price.edit');
  for (let i = 0; i < 3; i++) {
    await mw(mkReq(USER), mkRes(), jest.fn());
  }
  expect(alertMock.deliver).toHaveBeenCalledTimes(1);
  const [findings, meta] = alertMock.deliver.mock.calls[0];
  expect(findings[0].ruleId).toBe('privilege_probing');
  expect(meta.pharmacyId).toBe(1);
});

test('10 denials: revoke flag set, still 403, no session kill in hook #1', async () => {
  evaluatorMock.evaluateInline.mockImplementation(async (ids, ctx) => (
    ctx.throttle.count >= 3
      ? [{ ruleId: 'privilege_probing', action: 'security.detection.privilege_probing', severity: 'critical', summary: 'x', detail: { revoke: ctx.throttle.count >= 10 || ctx.throttle.level >= 1 } }]
      : []
  ));

  const mw = requireCapability('inventory.price.edit');
  let lastRes;
  for (let i = 0; i < 10; i++) {
    lastRes = mkRes();
    await mw(mkReq(USER), lastRes, jest.fn());
  }
  expect(lastRes.status).toHaveBeenCalledWith(403);
  const lastFindings = alertMock.deliver.mock.calls.at(-1)[0];
  expect(lastFindings[0].detail.revoke).toBe(true);
});

test('the deny event carries the count and bypasses the flood limiter', async () => {
  const mw = requireCapability('inventory.price.edit');
  await mw(mkReq(USER), mkRes(), jest.fn());
  await mw(mkReq(USER), mkRes(), jest.fn());

  expect(securityMock.record).toHaveBeenCalledTimes(2);
  const [, event, opts] = securityMock.record.mock.calls[0];
  expect(event.action).toBe('security.capability.denied');
  expect(event.after.count).toBe(1);
  expect(opts).toEqual({ skipFlood: true });
});

test('a throwing alert layer still yields 403 (middleware contract)', async () => {
  evaluatorMock.evaluateInline.mockRejectedValueOnce(new Error('boom'));
  const res = mkRes();
  await requireCapability('inventory.price.edit')(mkReq(USER), res, jest.fn());
  expect(res.status).toHaveBeenCalledWith(403);
});