/**
 * V13b mechanism fix: authenticate() populates req.user.capabilities from the
 * role, so the 15 route sites and three services that read it receive real
 * data instead of an always-empty array.
 *
 * Plain-literal mocks (no jest.requireActual), same template as the banking
 * smoke / stepup suites and devices-routes.
 */

jest.mock('../src/core/database/prisma', () => ({
  $queryRaw: jest.fn(),
}));

jest.mock('../src/core/audit/security-event', () => ({
  record: jest.fn().mockResolvedValue(undefined),
}));

const express = require('express');
const request = require('supertest');
const jwt = require('jsonwebtoken');
const prisma = require('../src/core/database/prisma');

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret-capabilities';
process.env.SEC_ENFORCE = 'enforce';
process.env.NODE_ENV = 'test';

const { authenticate } = require('../src/middleware/auth');

function appWithProbe() {
  const app = express();
  app.get('/probe', authenticate, (req, res) => {
    res.json({ capabilities: req.user && req.user.capabilities });
  });
  return app;
}

function tokenFor(role) {
  return jwt.sign(
    { userId: 1, pharmacyId: 100, role, iss: 'manzu', aud: 'pharmacy' },
    process.env.JWT_SECRET,
    { expiresIn: '5m' }
  );
}

function actorRow(role) {
  return {
    user_id: 1,
    user_status: 'ACTIVE',
    token_version: 0,
    must_change_pin: false,
    role,
    pharmacy_id: 100,
    locked_until: null,
    pharmacy_status: 'VERIFIED',
    pharmacy_is_active: true,
    family_alive: true,
    device_approval_required: false,
    device_ok: true,
  };
}

describe('authenticate populates req.user.capabilities from role', () => {
  test('MANAGER gets sales.view.all, contact reveal, rx and discount caps', async () => {
    prisma.$queryRaw.mockResolvedValueOnce([actorRow('MANAGER')]);
    const res = await request(appWithProbe())
      .get('/probe')
      .set('Authorization', 'Bearer ' + tokenFor('MANAGER'));
    expect(res.status).toBe(200);
    const caps = res.body.capabilities || [];
    expect(caps).toContain('sales.view.all');
    expect(caps).toContain('orders.contact.reveal');
    expect(caps).toContain('pos.sell.rx');
    expect(caps).toContain('pos.discount');
  });

  test('STAFF does not get sales.view.all', async () => {
    prisma.$queryRaw.mockResolvedValueOnce([actorRow('STAFF')]);
    const res = await request(appWithProbe())
      .get('/probe')
      .set('Authorization', 'Bearer ' + tokenFor('STAFF'));
    expect(res.status).toBe(200);
    const caps = res.body.capabilities || [];
    expect(caps).toContain('sales.view.own');
    expect(caps).not.toContain('sales.view.all');
  });

  test('PHARMACIST gets contact reveal, rx and discount, but not sales.view.all', async () => {
    prisma.$queryRaw.mockResolvedValueOnce([actorRow('PHARMACIST')]);
    const res = await request(appWithProbe())
      .get('/probe')
      .set('Authorization', 'Bearer ' + tokenFor('PHARMACIST'));
    expect(res.status).toBe(200);
    const caps = res.body.capabilities || [];
    expect(caps).toContain('orders.contact.reveal');
    expect(caps).toContain('pos.sell.rx');
    expect(caps).toContain('pos.discount');
    expect(caps).not.toContain('sales.view.all');
  });

  test('unknown role resolves to an empty list (deny by default)', async () => {
    prisma.$queryRaw.mockResolvedValueOnce([actorRow('OWNER')]);
    const res = await request(appWithProbe())
      .get('/probe')
      .set('Authorization', 'Bearer ' + tokenFor('OWNER'));
    expect(res.status).toBe(200);
    expect(res.body.capabilities).toEqual([]);
  });
});
