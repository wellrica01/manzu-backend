// src/jobs/detection-digest.js
//
// Daily security digest. One push per pharmacy, once a day, summarising the
// day's detection findings so a manager who does not sit in the Activity feed
// still learns what happened. Counts by rule with the top findings, not an
// exhaustive list — the Activity feed is the detail.
//
// Idempotent per pharmacy per day via PharmacySetting.lastDigestOn (the column
// P-11 added and nothing has used until now). Advisory lock so two Render
// instances cannot double-send. Best-effort delivery: a failed push writes
// ALERT_DELIVERY_FAILED and the digest does not retry that pharmacy today.
//
// Registered like src/jobs/process-payouts.js; the owner enables the schedule
// after review.

'use strict';

const prisma = require('../core/database/prisma');

const LOCK_NAME = 'job:detection-digest';
const TOP_N = 3;
const TZ = 'Africa/Lagos';

async function withLock(fn) {
  const [{ locked }] = await prisma.$queryRawUnsafe(
    `SELECT pg_try_advisory_lock(hashtext('${LOCK_NAME}')) AS locked`,
  );
  if (!locked) return;
  try {
    await fn();
  } finally {
    await prisma.$queryRawUnsafe(`SELECT pg_advisory_unlock(hashtext('${LOCK_NAME}'))`);
  }
}

// "Today" in Lagos, as a YYYY-MM-DD date for comparison with the column.
function lagosToday(now = new Date()) {
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit',
  });
  return fmt.format(now); // en-CA gives YYYY-MM-DD
}

function startOfLagosDay(now = new Date()) {
  // Lagos is UTC+1 with no DST: local midnight is 23:00 UTC the day before.
  const y = Number(new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric' }).format(now));
  const m = Number(new Intl.DateTimeFormat('en-CA', { timeZone: TZ, month: '2-digit' }).format(now));
  const d = Number(new Intl.DateTimeFormat('en-CA', { timeZone: TZ, day: '2-digit' }).format(now));
  return new Date(Date.UTC(y, m - 1, d, -1, 0, 0));
}

// Turn a day's findings into one short message. Pure, so it is unit-testable.
function formatDigest(events, { topN = TOP_N } = {}) {
  if (!events || events.length === 0) return null;

  const byAction = new Map();
  for (const e of events) {
    byAction.set(e.action, (byAction.get(e.action) || 0) + 1);
  }
  const total = events.length;
  const ordered = [...byAction.entries()].sort((a, b) => b[1] - a[1]);
  const named = ordered.slice(0, topN).map(([action, count]) => {
    const rule = String(action).replace(/^security\.detection\./, '');
    return `${rule} (${count})`;
  });

  const severityCounts = events.reduce((acc, e) => {
    const s = e.severity || 'info';
    acc[s] = (acc[s] || 0) + 1;
    return acc;
  }, {});
  const sevParts = ['critical', 'warning', 'info']
    .filter((s) => severityCounts[s])
    .map((s) => `${severityCounts[s]} ${s}`);

  return {
    title: `${total} security finding${total === 1 ? '' : 's'} yesterday`,
    body: `${named.join(', ')}${sevParts.length ? ` · ${sevParts.join(', ')}` : ''}`,
    total,
  };
}

async function digestForPharmacy(pharmacyId, now) {
  const settingsService = require('../domains/pharmacy/settings/settings.service');
  const settings = await settingsService.getSettings(pharmacyId);
  if (!settings.dailyDigest) return { sent: false, reason: 'disabled' };

  const today = lagosToday(now);
  const row = await prisma.pharmacySetting.findUnique({
    where: { pharmacyId },
    select: { lastDigestOn: true },
  });
  const last = row && row.lastDigestOn
    ? new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' })
        .format(new Date(row.lastDigestOn))
    : null;
  if (last === today) return { sent: false, reason: 'already_sent' };

  const since = startOfLagosDay(now);
  const events = await prisma.auditEvent.findMany({
    where: {
      pharmacyId,
      occurredAt: { gte: since },
      action: { startsWith: 'security.detection.' },
    },
    select: { action: true, severity: true },
    take: 500,
  });
  const digest = formatDigest(events);

  // Nothing happened: record the date so we do not scan again today, send
  // nothing. A quiet pharmacy is the normal case and must not get a push.
  const markSent = () => prisma.pharmacySetting.upsert({
    where: { pharmacyId },
    create: { pharmacyId, lastDigestOn: new Date(`${today}T00:00:00Z`) },
    update: { lastDigestOn: new Date(`${today}T00:00:00Z`) },
  });

  if (!digest) {
    await markSent();
    return { sent: false, reason: 'quiet' };
  }

  const { managersOf } = require('../core/detection/evaluator');
  const push = require('../domains/pharmacy/push/push.service');
  const managerIds = await managersOf(pharmacyId);
  if (managerIds.length === 0) {
    await markSent();
    return { sent: false, reason: 'no_managers' };
  }

  let sent = false;
  try {
    const res = await push.sendToUsers(managerIds, {
      title: digest.title,
      body: digest.body,
      data: { type: 'detection_digest', pharmacyId },
    });
    sent = Boolean(res && res.sent > 0);
  } catch (_) { /* fall through to the failure event */ }

  if (!sent) {
    try {
      const createAuditLog = require('../utils/audit-logger').createAuditLog;
      await createAuditLog({
        action: 'alert.delivery.failed',
        entityType: 'Pharmacy',
        entityId: pharmacyId,
        pharmacyId,
        severity: 'warning',
        actorType: 'system',
        actorId: null,
        actorLabel: 'System',
        details: { channel: 'push', failedFor: 'detection_digest', reason: 'no tickets accepted' },
      });
    } catch (_) { /* best effort */ }
  }

  await markSent();
  return { sent };
}

async function runOnce(now = new Date()) {
  let result = { pharmacies: 0, sent: 0 };
  await withLock(async () => {
    const pharmacies = await prisma.pharmacy.findMany({
      where: { isActive: true },
      select: { id: true },
    });
    result.pharmacies = pharmacies.length;
    for (const p of pharmacies) {
      try {
        const r = await digestForPharmacy(p.id, now);
        if (r.sent) result.sent += 1;
      } catch (err) {
        console.error('detection-digest failed for pharmacy', { pharmacyId: p.id, message: err && err.message });
      }
    }
  });
  return result;
}

function initializeDigestJob() {
  if (process.env.DETECTION_JOBS_ENABLED !== 'true') {
    console.log('detection-digest skipped (DETECTION_JOBS_ENABLED unset)');
    return;
  }
  const cron = require('node-cron');
  cron.schedule('0 8 * * *', () => {
    runOnce().catch((err) => {
      console.error('detection-digest run failed', { message: err && err.message });
    });
  }, { timezone: 'Africa/Lagos' });
  console.log('detection-digest initialized (daily 08:00 Lagos)');
}

module.exports = { runOnce, initializeDigestJob, formatDigest, lagosToday, startOfLagosDay, digestForPharmacy };
