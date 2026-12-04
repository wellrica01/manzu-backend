// src/jobs/detection-rollup.js
//
// Every 15 minutes, evaluate the rollup rules per pharmacy. Reads only;
// findings go through alert.service, which writes events and pushes managers.
// Registered like src/jobs/process-payouts.js; the owner enables the schedule
// after review. Advisory lock so two Render instances cannot double-run.

'use strict';

const prisma = require('../core/database/prisma');
const { evaluateRollup } = require('../core/detection/evaluator');
const alert = require('../domains/pharmacy/detection/alert.service');

const LOCK_NAME = 'job:detection-rollup';
const ROLLUP_RULES = ['void_discount_abuse', 'stock_shrinkage'];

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

async function runOnce() {
  await withLock(async () => {
    const pharmacies = await prisma.pharmacy.findMany({
      where: { isActive: true },
      select: { id: true },
    });
    for (const p of pharmacies) {
      const findings = await evaluateRollup(ROLLUP_RULES, {
        pharmacyId: p.id,
        actor: null,
      });
      await alert.deliver(findings, { pharmacyId: p.id, actor: null });
    }
  });
}

function initializeRollupJob() {
  if (process.env.DETECTION_JOBS_ENABLED !== 'true') {
    console.log('detection-rollup skipped (DETECTION_JOBS_ENABLED unset)');
    return;
  }
  const cron = require('node-cron');
  cron.schedule('*/15 * * * *', () => {
    runOnce().catch((err) => {
      console.error('detection-rollup run failed', { message: err && err.message });
    });
  }, { timezone: 'Africa/Lagos' });
  console.log('detection-rollup initialized (every 15 min)');
}

module.exports = { runOnce, initializeRollupJob, ROLLUP_RULES };