// src/core/detection/evaluator.js
//
// Driver for the rule registry. Two entry points:
//   evaluateInline(ruleIds, partialCtx)  — from a handler, after the action
//   evaluateRollup(ruleIds, partialCtx)  — from the 15-min detection-rollup job
//
// The evaluator owns the ONLY database reads rules can see. It never writes
// events or sends pushes; that is alert.service's job. Findings returned are
// pure data.

'use strict';

const prisma = require('../database/prisma');

// Redaction denylist on top of the catalogue allow-list. The writer redacts
// with redactFor(); this protects what reaches a rule's evaluate() so a rule
// cannot echo a secret into its summary.
const REDACTED_KEYS = new Set([
  'pin', 'password', 'token', 'refreshToken', 'accessToken',
  'accountNumber', 'recipientCode', 'inviteCode', 'messageBody',
  'phone', 'email', 'address',
]);

function redact(obj) {
  if (obj == null || typeof obj !== 'object') return obj;
  if (Array.isArray(obj)) return obj.map(redact);
  const out = {};
  for (const [k, v] of Object.entries(obj)) {
    out[k] = REDACTED_KEYS.has(k) ? '[redacted]' : redact(v);
  }
  return out;
}

async function recentEvents({ pharmacyId, actorId, windowMs, limit = 500 }) {
  const since = new Date(Date.now() - windowMs);
  const where = { pharmacyId, occurredAt: { gte: since } };
  if (actorId != null) where.actorId = String(actorId);
  const rows = await prisma.auditEvent.findMany({
    where,
    orderBy: { occurredAt: 'desc' },
    take: limit,
    select: { action: true, occurredAt: true, actorId: true, after: true },
  });
  return rows.map(r => ({
    action: r.action,
    occurredAt: r.occurredAt,
    actorId: r.actorId,
    payload: redact(r.after || {}),
  }));
}

async function recentSales({ pharmacyId, cashierId, windowMs, limit = 1000 }) {
  const since = new Date(Date.now() - windowMs);
  const where = { pharmacyId, createdAt: { gte: since } };
  if (cashierId != null) where.cashierId = cashierId;
  return prisma.sale.findMany({
    where,
    orderBy: { createdAt: 'desc' },
    take: limit,
    select: {
      id: true, cashierId: true, totalKobo: true, discountKobo: true,
      status: true, createdAt: true,
    },
  });
}

async function recentAdjustments({ pharmacyId, userId, windowMs, limit = 1000 }) {
  const since = new Date(Date.now() - windowMs);
  const where = { pharmacyId, createdAt: { gte: since } };
  if (userId != null) where.userId = userId;
  return prisma.stockAdjustment.findMany({
    where,
    orderBy: { createdAt: 'desc' },
    take: limit,
    select: { id: true, userId: true, delta: true, reasonCode: true, createdAt: true },
  });
}

async function managersOf(pharmacyId) {
  const rows = await prisma.pharmacyUser.findMany({
    where: { pharmacyId, role: 'MANAGER', status: 'ACTIVE' },
    select: { id: true },
  });
  return rows.map(r => r.id);
}

// Materialise only the helpers the rules will read. A rule that never
// touches recentEvents must not pay for its query. The returned ctx has
// ARRAYS on recentEvents / recentSales / recentAdjustments, matching the
// contract the rules are written against.
async function buildContext(partial, ruleIds) {
  const windowMs = (partial.windowMs && Number(partial.windowMs)) || 60 * 60 * 1000;
  const dayMs = 24 * 60 * 60 * 1000;

  const needs = new Set();
  const { byId } = require('./rules'); // lazy to avoid an import cycle at load
  for (const id of ruleIds || []) {
    const rule = byId[id];
    if (!rule) continue;
    // Rules read only these three helpers; ask each rule which it needs by
    // looking at the source it uses is brittle, so we ask the rule.
    if (typeof rule.needs === 'function') {
      for (const n of rule.needs()) needs.add(n);
    }
  }

  const ctx = {
    now: new Date(),
    pharmacyId: null,
    actor: null,
    settings: null,
    event: null,
    throttle: null,
    recentEvents: [],
    recentSales: [],
    recentAdjustments: [],
    ...partial,
  };

  if (needs.has('recentEvents')) {
    ctx.recentEvents = await recentEvents({
      pharmacyId: ctx.pharmacyId,
      actorId: partial.actorId,
      windowMs,
    });
  }
  if (needs.has('recentSales')) {
    ctx.recentSales = await recentSales({ pharmacyId: ctx.pharmacyId, windowMs: dayMs });
  }
  if (needs.has('recentAdjustments')) {
    ctx.recentAdjustments = await recentAdjustments({ pharmacyId: ctx.pharmacyId, windowMs: dayMs });
  }
  return ctx;
}

async function run(ruleIds, partial) {
  const ctx = await buildContext(partial, ruleIds);
  const { byId } = require('./rules');
  const findings = [];
  for (const id of ruleIds) {
    const rule = byId[id];
    if (!rule) continue;
    try {
      const f = await rule.evaluate(ctx);
      if (f) findings.push(f);
    } catch (err) {
      console.error('detection rule failed', { ruleId: id, message: err && err.message });
    }
  }
  return findings;
}

async function evaluateInline(ruleIds, partial) {
  return run(ruleIds, buildContext(partial));
}

async function evaluateRollup(ruleIds, partial) {
  return run(ruleIds, buildContext(partial));
}

module.exports = {
  evaluateInline,
  evaluateRollup,
  managersOf,
  redact,
  _internal: { recentEvents, recentSales, recentAdjustments, buildContext },
};