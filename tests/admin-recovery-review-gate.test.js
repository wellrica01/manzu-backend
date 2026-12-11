process.env.JWT_SECRET = 'test-gate-secret-0123456789abcdef-0123456789-ok';
process.env.JWT_SECRET_ADMIN = process.env.JWT_SECRET;
process.env.SEC_ENFORCE = 'enforce';
process.env.NODE_ENV = 'test';

const mockQueryRaw = jest.fn();
jest.mock('../src/core/database/prisma', () => ({ $queryRaw: (...a) => mockQueryRaw(...a) }));
jest.mock('../src/core/audit/security-event', () => ({ record: jest.fn().mockResolvedValue(undefined) }));
jest.mock('../src/core/throttle', () => ({ hit: jest.fn().mockResolvedValue({ allowed: true }) }));

const express = require('express');
const request = require('supertest');
const jwt = require('jsonwebtoken');
const { authenticate } = require('../src/middleware/auth');

const row = (extra = {}) => ({ admin_id: 7, role: 'SUPER_ADMIN', disabled_at: null, locked_until: null, token_version: 0, family_alive: true, recovery_review_pending: false, ...extra });
const token = jwt.sign({ adminId: 7, role: 'SUPER_ADMIN', sid: 'fam-1', tv: 0, iss: 'manzu', aud: 'admin' }, process.env.JWT_SECRET, { expiresIn: '5m' });

function appAt(baseUrl) {
  const app = express();
  const router = express.Router();
  router.get('/anything', authenticate, (req, res) => res.status(200).json({ ok: true }));
  app.use(baseUrl, router);
  return app;
}
const get = (app, url) => request(app).get(url).set('Authorization', 'Bearer ' + token);

beforeEach(() => mockQueryRaw.mockReset());

describe('recovery-review gate (A-03d)', () => {
  test('after a recovery code was used, an admin route is refused with RECOVERY_REVIEW_REQUIRED (403)', async () => {
    mockQueryRaw.mockResolvedValue([row({ recovery_review_pending: true })]);
    const res = await get(appAt('/api/admin'), '/api/admin/anything');
    expect(res.status).toBe(403);
    expect(res.body.error).toBe('RECOVERY_REVIEW_REQUIRED');
  });

  test('the admin\'s own sign-in security routes stay reachable, so they can regenerate their codes', async () => {
    mockQueryRaw.mockResolvedValue([row({ recovery_review_pending: true })]);
    const res = await get(appAt('/api/admin/auth'), '/api/admin/auth/anything');
    expect(res.status).toBe(200);
  });

  test('without a pending review, normal admin routes work', async () => {
    mockQueryRaw.mockResolvedValue([row()]);
    expect((await get(appAt('/api/admin'), '/api/admin/anything')).status).toBe(200);
  });

  test('a pharmacy-prefixed path cannot borrow the exemption', async () => {
    mockQueryRaw.mockResolvedValue([row({ recovery_review_pending: true })]);
    const res = await get(appAt('/api/administrator'), '/api/administrator/anything');
    expect(res.status).toBe(403);
  });
});
