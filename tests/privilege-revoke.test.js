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

jest.mock('../src/core/audit/security-event', () => ({ record: jest.fn(async () => ({})) }));
jest.mock('../src/core/detection/evaluator', () => ({ evaluateInline: jest.fn(async () => []) }));
jest.mock('../src/domains/pharmacy/detection/alert.service', () => ({ deliver: jest.fn(async () => {}) }));
jest.mock('../src/core/context/actor-context', () => ({ currentActor: () => null }));
jest.mock('../src/domains/auth/pharmacy/pharmacy-session.service', () => ({
  revokeAllForUser: jest.fn(async () => ({})),
}));

const evaluatorMock = require('../src/core/detection/evaluator');
const sessionMock = require('../src/domains/auth/pharmacy/pharmacy-session.service');
const { requireCapability } = require('../src/core/authz/require-capability');

function mkReq() {
  return { user: { userId: 7, pharmacyId: 1, role: 'STAFF' }, headers: {}, method: 'GET', path: '/x' };
}
function mkRes() {
  const res = {};
  res.status = jest.fn(() => res);
  res.json = jest.fn(() => res);
  return res;
}

const REVOKE_FINDING = [{
  ruleId: 'privilege_probing',
  action: 'security.detection.privilege_probing',
  severity: 'critical',
  summary: 'x',
  detail: { revoke: true, count: 10, level: 0 },
}];

beforeEach(() => {
  jest.clearAllMocks();
  process.env.SEC_ENFORCE = 'enforce';
  delete process.env.DETECTION_REVOKE_ENABLED;
  evaluatorMock.evaluateInline.mockResolvedValue([]);
  sessionMock.revokeAllForUser.mockResolvedValue({});
});

test('flag off: a revoke finding records and alerts but does not kill the session', async () => {
  evaluatorMock.evaluateInline.mockResolvedValueOnce(REVOKE_FINDING);
  const res = mkRes();
  await requireCapability('inventory.price.edit')(mkReq(), res, jest.fn());
  expect(res.status).toHaveBeenCalledWith(403);
  expect(sessionMock.revokeAllForUser).not.toHaveBeenCalled();
});

test('flag on: a revoke finding kills every session for the user, and still returns 403', async () => {
  process.env.DETECTION_REVOKE_ENABLED = 'true';
  evaluatorMock.evaluateInline.mockResolvedValueOnce(REVOKE_FINDING);
  const res = mkRes();
  await requireCapability('inventory.price.edit')(mkReq(), res, jest.fn());
  expect(sessionMock.revokeAllForUser).toHaveBeenCalledWith(7);
  expect(res.status).toHaveBeenCalledWith(403);
});

test('flag on but finding without revoke: no session kill', async () => {
  process.env.DETECTION_REVOKE_ENABLED = 'true';
  evaluatorMock.evaluateInline.mockResolvedValueOnce([{
    ruleId: 'privilege_probing', action: 'x', severity: 'warning', summary: 'x', detail: { revoke: false },
  }]);
  const res = mkRes();
  await requireCapability('inventory.price.edit')(mkReq(), res, jest.fn());
  expect(sessionMock.revokeAllForUser).not.toHaveBeenCalled();
  expect(res.status).toHaveBeenCalledWith(403);
});

test('a throwing revoke still returns 403', async () => {
  process.env.DETECTION_REVOKE_ENABLED = 'true';
  evaluatorMock.evaluateInline.mockResolvedValueOnce(REVOKE_FINDING);
  sessionMock.revokeAllForUser.mockRejectedValueOnce(new Error('db down'));
  const res = mkRes();
  await requireCapability('inventory.price.edit')(mkReq(), res, jest.fn());
  expect(res.status).toHaveBeenCalledWith(403);
});