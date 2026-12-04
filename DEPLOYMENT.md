# Deployment & Operations

Current-state deployment constraints and operational notes for the Manzu
backend. Updated as the system changes.

Historical note: `DEPLOY_PHASE_1.md` is an incomplete Phase-1 deploy runbook
(it truncates mid-SQL at line 45). Do not rely on it. This file supersedes it.

---

## 1. Deployment target

| Field | Value |
|---|---|
| Platform | Render - Web Service |
| Plan | Free (single instance; sleeps on inactivity) |
| Service ID | `srv-d2aac...3aifl6g` |
| Live URL | `https://manzu-backend.onrender.com` |
| Deploying branch | `med-version` (merging to it deploys) |
| Auto-deploy | Yes, on merge to `med-version` |
| Manual deploy | Render dashboard -> Deploys -> Manual Deploy |

Free tier behaviour: the service **spins down after inactivity** and cold-starts
on the next request (~50 s). See sections 3 and 4.

---

## 2. The single-instance invariant

All background jobs in `src/jobs/` are scheduled **in-process** via `node-cron`.
Every cron **runs on every backend instance** that is alive.

- On the current Free tier this is safe **by construction**: exactly one
  instance, no scaling path.
- It is **NOT** safe if the backend is ever scaled to >1 instance (paid
  tier with replicas, horizontal autoscaling, blue/green with overlap,
  etc.). Every unlocked cron would then fire on every instance, causing:

| Job | File | Effect of running twice |
|---|---|---|
| Daily payouts (23:00 Lagos) | `process-payouts.js` | **Duplicate payouts to banks** |
| Failed-payout retry (every 2h) | `process-payouts.js` | Duplicate retries |
| Daily payout report (midnight) | `process-payouts.js` | Duplicate reports (noisy, harmless) |
| Refund processing (5/10/15 min) | `process-refunds.js` | Duplicate refund attempts |
| Expire prescriptions (01:00) | `cron.js` | Duplicate expiry updates (idempotent) |
| Pending cleanup jobs | `cron.js` | Duplicate cleanups (mostly idempotent) |
| Daily/weekly/monthly backups | `backup-database.js` | Duplicate backup files (noisy, wasteful) |
| Detection rollup (15 min) | `detection-rollup.js` | **Safe** - wrapped in `pg_try_advisory_lock` |
| Detection digest (08:00) | `detection-digest.js` | **Safe** - wrapped in `pg_try_advisory_lock` |

### Before scaling to more than one instance

Wrap **every** job in the table above that is not already locked, using the
pattern in `detection-rollup.js` and `detection-digest.js` (a `withLock(fn)`
helper that calls `pg_try_advisory_lock(hashtext(LOCK_NAME))` before running
and `pg_advisory_unlock` in a `finally`). Do not scale until that is done and
tested.

This is **V8 of the Doc 2 audit** (4 Dec 2026) - it is the single easiest way
to create a money-moving bug by changing a hosting setting.

---

## 3. Cron reliability on the Free tier

Because the Free tier sleeps on inactivity, `node-cron` timers **do not fire
while the service is asleep**. In practice:

- **Bank-change activation is safe.** `getEffectiveRecipient()` in
  `pharmacy-banking.service.js` promotes due changes **lazily on every read**,
  not via any cron. Correctness does not depend on a scheduled run.
- **Everything else** in the table above may silently not run on a given day.
  For a pilot pharmacy, this means: payouts may be delayed until the service
  wakes; refunds may lag; backups may be skipped; expiry warnings may be
  missed.

### For pilot readiness, choose one

- **(a) Upgrade Render** to a paid instance that stays awake. Simplest fix;
  also unlocks section 2s work only if you deliberately scale.
- **(b) Move critical jobs out of process.** Run them as **Render Cron Jobs**
  against the same database. The job code in `src/jobs/` can be invoked
  directly with `node -e "require('./src/jobs/process-payouts').processDailyPayouts()"`.
- **(c) Accept the current state for pilot use**, document it to pilot
  pharmacies, and use a manual wake (open the app, hit any endpoint) at the
  operational moment (e.g. 23:00 Lagos for payouts).

---

## 4. Deploying

1. Work on a feature branch off `med-version`; never commit directly.
2. Run `npx jest --runInBand` - full suite must be green.
3. Merge to `med-version`.
4. Render auto-deploys `med-version`. Watch the Deploys tab.
5. Smoke test the live URL.

## 5. Rolling back

Render dashboard -> Deploys -> select the last known-good deploy -> **Redeploy**.
No data migrations are bundled with deploy in this phase, so rollback is safe.

---

## 6. What does NOT belong in this repository

These are workspace artifacts and real secrets. They are `.gitignore`d today;
keep it that way.

- `.env`, `.env.development`, `.env.production`, `.env.staging` (real secrets;
  only `.env.example` is tracked)
- `jest-*.log` (`*.log` is ignored)
- one-off reports (`*-report-*.json`, `assignment-report-*.json`)
- `P-*-status.md` (build-phase status files - historical; if you want to keep
  them, move them under `docs/status/` so the root stays readable)

**Never rotate secrets by editing a committed file.** Generate the new value,
paste it into Renders Environment settings, then update `.env.example` if the
shape changed.
