# P-12 — Detection rules. Step 1 done (backend).

## Commit
- `c3a3721` — registry (15 rules), evaluator, alert delivery, roll-up job,
  16 catalogue entries. 9 files, 1130 insertions. No SQL.

**Full suite: 67 suites, 489 tests, green** (was 64/461 before this commit;
+27 tests across three new files).

## "Done when" evidence (Doc 2 §9.1)
> Each rule in 7.2 has a test that fires it and a test that does not.

| Criterion | Evidence |
|---|---|
| Fire / not-fire pair per rule | `tests/detection-rules.test.js` — 17 tests, every rule asserted below threshold (`null`) and at threshold (finding with the right `action`) |
| Every action bound to the catalogue | `rules.js` uses `ACTIONS.*` for every literal; a rename fails at require time, not silently at runtime |
| Rules are pure | No rule imports Prisma; the evaluator supplies `recentEvents` / `recentSales` / `recentAdjustments` / `throttle` / `settings` |
| Read set is explicit | Each rule declares `needs()`; `buildContext` materialises only those helpers. A rule that touches nothing triggers no query (`detection-evaluator.test.js`) |
| A rule that throws does not break the action | try/catch per rule in `run()`, logged, run continues |
| Alerts go to managers, not the pharmacy | `alert.service` calls `push.sendToUsers(managerIds, …)`, never `sendToPharmacy`; asserted in `detection-alert.test.js` |
| Alert delivery failure is visible | `sendToUsers` returning `sent === 0` or throwing writes `ALERT_DELIVERY_FAILED` with `channel` + `failedFor`; never throws |
| Catalogue completeness | `missingMeta` require-time guard in `pharmacy-activity.service.js` fired during the first full run and named all 16 missing keys — fixed by adding the `ACTION_META` rows, guard untouched |
| Detection is best-effort | `FAIL_CLOSED` untouched: no `DETECTION_*` and not `ALERT_DELIVERY_FAILED`. A detection write failing can never roll back the sale or login it observed |

## The two reads the P-11 handover asked for — answered

1. **Push sender** — `src/domains/pharmacy/push/push.service.js`.
   `sendToUsers(ids, {title, body, data})` and `sendToPharmacy(pharmacyId, …)` are
   the two primitives. `sendToUsers` returns `{sent, failed, pruned}` and already
   prunes dead tokens. `notifications.js` is customer email/SMS (SendGrid/Twilio),
   not on this path. Consequence: `alert.service` resolves manager ids and uses
   `sendToUsers`; using `sendToPharmacy` would have leaked security alerts to every
   staff device.
2. **Throttle** — `src/core/throttle/index.js` + `postgres-store.js`.
   `hit({class, key, windowMs, max, lockoutMinutes}) → {allowed, retryAfterMs, count, level}`;
   `reset({class, key})`. `AuthThrottle` row carries `level`, which increments on
   every lockout — exactly the escalation counter §7.2's privilege-probing rule
   needs ("3 → warn; 10 → revoke"). **`sec-06` was not needed.** P-12 ships zero SQL.

## Rules and their wiring status

| Rule | Mode | Fires today? |
|---|---|---|
| brute_force | inline | step 2 — needs the login handler to pass `throttle` |
| credential_stuffing | inline | step 2 — needs `accountKey` on `AUTH_LOGIN_FAILED` |
| new_device | inline | wired: reacts to `DEVICE_APPROVED`/`DEVICE_DENIED` (P-13 already writes these) |
| refresh_reuse | inline | wired: reacts to `SUSPICIOUS_TOKEN_REUSE` (P-04 already writes it) |
| off_hours | inline | step 2 — needs `settings.offHours` computed by the caller |
| void_discount_abuse | rollup | wired: reads `Sale` rows; cron enablement is the owner's action |
| stock_shrinkage | inline+rollup | inline wired to `INVENTORY_ADJUSTED`; rollup reads `StockAdjustment` |
| price_manipulation | inline | wired: reacts to `INVENTORY_PRICE_CHANGED` (P-10 writes it) |
| bulk_cancellation | inline | wired: reacts to `ORDER_CANCELLED` / `PHARMACY_ORDER_REJECTED` |
| privilege_probing | inline | step 2 — needs the denial path to call `throttle.hit` and pass the result |
| sale_integrity | inline | wired: reacts to `POS_TOTAL_MISMATCH` (P-09 writes it) |
| money_sensitive | inline | wired: reacts to role change / PIN reset / removal / bank change |
| dormant_wakeup | inline | step 2 — needs `inactiveDays` on `AUTH_LOGIN` |
| payout_risk | inline | step 2 — needs `bankChangePending`/`bankChangeInReview` on the payout event |
| contact_harvesting | inline | step 2 — needs the reveal handler to emit `ORDER_CONTACT_REVEALED` (name added to the catalogue now) |

Six of fifteen are fully wired; nine need a step-2 handler hook. The fire/not-fire
pair for all fifteen passes today against a synthetic `ctx`, which is the §9.1
criterion — but "wired to a real event" is step 2's job and is listed above so it
is not mistaken for done.

## What step 1 does not do

- **Handler wiring** (step 2) — one commit per handler, each with its own
  fire/no-fire pair: login, denial path, `recordSale`, price edit, order cancel,
  payout, contact reveal.
- **Daily digest cron** (`jobs/digest.js`, step 3) — uses
  `PharmacySetting.lastDigestOn` (P-11 column). `ALERT_DELIVERY_FAILED` is the
  interim visibility until Guide B's outbox exists.
- **Roll-up cron enablement** — `jobs/detection-rollup.js` exists and is
  advisory-locked; registering the schedule next to `process-payouts` is an
  owner action, not code.
- **`sec-06`** — not needed (see throttle answer above).

## Owner actions
- [ ] Run `detection-rollup` on a schedule (same place as `process-payouts`);
      advisory lock prevents double-run if Render scales past one instance.
- [ ] No SQL to run. Ledger unchanged: `sec-03c`, `sec-03d`, `sec-05` local ✅
      and Supabase ✅; nothing pending.

## Hand-off to P-03-mobile
- The six wired rules produce alerts with no client change; the manager feed
  (P-11) shows them. Nothing here blocks P-03.
- `ALERT_DELIVERY_FAILED` summary template reads `channel` and `failedFor`;
  keep those field names if the digest cron reshapes the event.

## Hand-off to P-12 step 2
- `evaluator.evaluateInline(ruleIds, ctx)` is the entry point; call it after the
  action, pass `alert.deliver(findings, {pharmacyId, actor})`. Both are
  best-effort and never throw, so a handler can call them without a guard.
- For `privilege_probing`, call `throttle.hit({class: 'detection:privilege_probe',
  key: userId, windowMs: 10*60*1000, max: 10, lockoutMinutes: 0})` in the denial
  path and pass the result as `ctx.throttle`. The `level` return drives the
  revoke branch.