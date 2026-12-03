// src/domains/pharmacy/detection/alert.service.js
//
// Takes findings from the evaluator and does two things, in order:
//   1. write one actor-attributed AuditEvent per finding (createAuditLog shim)
//   2. for warning|critical, push every ACTIVE manager of the pharmacy
//
// Scope: alerts go to managers, NOT the whole pharmacy. That is why the
// service calls push.sendToUsers(managerIds, ...), not push.sendToPharmacy.
// Guide B's outbox does not exist yet; delivery is best-effort inside
// try/catch, and a failed push writes ALERT_DELIVERY_FAILED via the same shim
// so a silent failure is itself visible. Never throws.

'use strict';

const createAuditLog = require('../../../utils/audit-logger').createAuditLog;
const { ACTIONS } = require('../../../core/audit/catalogue');
const push = require('../push/push.service');
const { managersOf } = require('../../../core/detection/evaluator');

const PUSH_SEVERITIES = new Set(['warning', 'critical']);

// Severity written to the row: the finding's severity is a hint, but the
// activity catalogue is the source of truth. ACTION_META[action].severity
// wins at read time; here we just need a valid value for the write.
function severityOf(finding) {
  return finding.severity || 'info';
}

async function deliver(findings, { pharmacyId, actor }) {
  if (!Array.isArray(findings) || findings.length === 0) return;

  const needsPush = findings.some(f => PUSH_SEVERITIES.has(f.severity));
  const managerIds = needsPush ? await managersOf(pharmacyId) : [];

  for (const f of findings) {
    // 1. audit event — actor-attributed for inline rules, system for roll-ups
    try {
      await createAuditLog({
        action: f.action,
        entityType: 'Pharmacy',
        entityId: pharmacyId,
        pharmacyId,
        severity: severityOf(f),
        actorType: actor && actor.id ? 'user' : 'system',
        actorId: actor && actor.id ? String(actor.id) : null,
        actorLabel: actor && actor.label ? actor.label : 'System',
        details: f.detail || {},          // ← was `after:`
      });
    } catch (err) {
      // eslint-disable-next-line no-console
      console.error('alert audit write failed', { ruleId: f.ruleId, message: err && err.message });
      continue;
    }

    // 2. push managers for warning|critical
    if (PUSH_SEVERITIES.has(f.severity) && managerIds.length > 0) {
      try {
        const res = await push.sendToUsers(managerIds, {
          title: 'Security alert',
          body: f.summary,
          data: { type: 'detection', ruleId: f.ruleId, severity: f.severity },
        });
        if (!res || res.sent === 0) {
          await writeDeliveryFailure({ pharmacyId, finding: f, managerCount: managerIds.length });
        }
      } catch (err) {
        await writeDeliveryFailure({
          pharmacyId, finding: f, managerCount: managerIds.length, err,
        });
      }
    }
  }
}

async function writeDeliveryFailure({ pharmacyId, finding, managerCount, err }) {
  try {
    await createAuditLog({
      action: ACTIONS.ALERT_DELIVERY_FAILED,
      entityType: 'Pharmacy',
      entityId: pharmacyId,
      pharmacyId,
      severity: 'warning',
      actorType: 'system',
      actorId: null,
      actorLabel: 'System',
      details: {
        channel: 'push',
        failedFor: finding.ruleId,
        reason: err ? String(err.message || err) : 'no tickets accepted',
      },
    });
  } catch (e) {
    // eslint-disable-next-line no-console
    console.error('ALERT_DELIVERY_FAILED write failed', { message: e && e.message });
  }
}

module.exports = { deliver };