// src/routes/pharmacy-activity.js
// P-11 activity feed. Four routes, mounted from src/routes/pharmacy.js:
//   GET  /api/pharmacy/activity                -> listActivity
//   GET  /api/pharmacy/activity/summary        -> summariseActivity
//   GET  /api/pharmacy/activity/security/overview -> securityOverview
//   POST /api/pharmacy/activity/events/report  -> reportEvent
// Doc 2 §7.1. All four carry a policy tag (required by the route-policy test).

const express = require('express');
const router = express.Router();
const { authenticatePharmacy } = require('../middleware/auth');
const { requireCapability, requireAnyCapability } = require('../core/authz/require-capability');
const { sendError } = require('../core/errors/send-error');
const service = require('../domains/pharmacy/activity/pharmacy-activity.service');

// GET /api/pharmacy/activity
router.get(
  '/',
  authenticatePharmacy,
  requireAnyCapability(['activity.view', 'self.activity'], { tier: 'T0', rate: 'read' }),
  async (req, res) => {
    try {
      const result = await service.listActivity({
        actor: req.user,
        pharmacyId: req.user.pharmacyId,
        cursor: req.query.cursor,
        actorFilter: req.query.actor,
        category: req.query.category,
        severity: req.query.severity,
        from: req.query.from,
        to: req.query.to,
        limit: req.query.limit,
      });
      res.json({ ok: true, ...result });
    } catch (err) {
      if (err.code === 'VALIDATION_ERROR') return sendError(res, 400, 'VALIDATION_ERROR', err.message);
      return sendError(res, 500, 'INTERNAL_ERROR');
    }
  }
);

// GET /api/pharmacy/activity/summary?actor=&date=
router.get(
  '/summary',
  authenticatePharmacy,
  requireCapability('activity.view', { tier: 'T0', rate: 'read' }),
  async (req, res) => {
    try {
      const result = await service.summariseActivity({
        actor: req.user,
        pharmacyId: req.user.pharmacyId,
        targetActorId: req.query.actor,
        date: req.query.date,
      });
      res.json({ ok: true, ...result });
    } catch (err) {
      if (err.code === 'VALIDATION_ERROR') return sendError(res, 400, 'VALIDATION_ERROR', err.message);
      if (err.code === 'FORBIDDEN_CAPABILITY') return sendError(res, 403, 'FORBIDDEN_CAPABILITY');
      return sendError(res, 500, 'INTERNAL_ERROR');
    }
  }
);

// GET /api/pharmacy/activity/security/overview
router.get(
  '/security/overview',
  authenticatePharmacy,
  requireCapability('activity.view', { tier: 'T0', rate: 'read' }),
  async (req, res) => {
    try {
      const result = await service.securityOverview({
        actor: req.user,
        pharmacyId: req.user.pharmacyId,
      });
      res.json({ ok: true, ...result });
    } catch (err) {
      if (err.code === 'FORBIDDEN_CAPABILITY') return sendError(res, 403, 'FORBIDDEN_CAPABILITY');
      return sendError(res, 500, 'INTERNAL_ERROR');
    }
  }
);

// POST /api/pharmacy/activity/events/report { targetEventId, note }
router.post(
  '/events/report',
  authenticatePharmacy,
  requireCapability('self.report', { tier: 'T0', rate: 'device' }),
  async (req, res) => {
    try {
      const { targetEventId, note } = req.body || {};
      if (!targetEventId) return sendError(res, 400, 'VALIDATION_ERROR', 'targetEventId is required');
      const result = await service.reportEvent({
        actor: req.user,
        pharmacyId: req.user.pharmacyId,
        targetEventId,
        note,
      });
      res.status(201).json({ ok: true, ...result });
    } catch (err) {
      if (err.code === 'FORBIDDEN_CAPABILITY') return sendError(res, 403, 'FORBIDDEN_CAPABILITY');
      return sendError(res, 500, 'INTERNAL_ERROR');
    }
  }
);

module.exports = router;