# P-12 — Detection rules. Done (backend).

## Commits

| Commit | What |
|---|---|
| `c3a3721` | Registry (15 rules), evaluator, alert delivery, roll-up job, 16 catalogue entries. No SQL. |
| `(hook #1)` | `privilege_probing` on the capability denial path; `skipFlood` on `security.record`. |
| `(hook #2)` | `sale_integrity`; `POS_TOTAL_MISMATCH` audit gap fix; `alert.service` `details` fix. |
| `(hook #3)` | `price_manipulation`, `stock_shrinkage` on the three inventory write paths. |
| `(hook #4)` | `bulk_cancellation`; `PHARMACY_ORDER_CANCELLED` catalogued; two missing order audit writes. |
| `(hook #5)` | `brute_force`, `credential_stuffing`, `dormant_wakeup` on the login path. |
| `be56bff` | `payout_risk` + P-08 bank-hold enforcement on all three payout paths. |
| `(hook #7)` | Contact masking (§3.3), reveal endpoint, `contact_harvesting`. |
| `(hook #8)` | `off_hours` + operating-hours helper. |
| `(hook #1b)` | `privilege_probing` revoke at 10, gated on `DETECTION_REVOKE_ENABLED`. |
| `(digest)` | Daily digest + env-gated job scheduling. |

**Full suite: 78 suites, 537 tests, green** (was 64/461 before P-12; +76 tests).

**Zero SQL. Zero schema changes.** `sec-06` was not needed — `AuthThrottle.level`
already carries the escalation counter.

---

## The headline: five of eight hooks found a missing mechanism

P-12 was scoped as "write the rules and wire them." In practice, because each
rule reads a specific event, wiring it meant checking that the event is actually
written — and five times it was not. This is the substantive result of the
package, not a footnote.

| Hook | What the detection layer found |
|---|---|
| #2 | `POS_TOTAL_MISMATCH` was catalogued, allow-listed and read by a rule — **nothing wrote it.** The rule would have been dead in production. |
| #4 | `PHARMACY_ORDER_CANCELLED` was written as a raw string and **was not in the catalogue**; the bulk unpaid-cancel path wrote **no audit event at all**; `rejectOrder` wrote none either. `bulk_cancellation` could not see pharmacy cancels. |
| #5 | The per-account login throttle was **removed in P-04.2b2** and replaced by the `lockedUntil` column, so `brute_force` had no counter to read. `credential_stuffing` had no `accountKey` and no IP on any event. |
| #6 | **P-08's bank hold existed but no payout path called it.** `getEffectiveRecipient` was written, exported, and commented "the only function the payout paths should call" — and all three payout paths still read `Pharmacy.recipientCode` directly. **A payout could run inside the 48-hour hold window.** |
| #7 | **§3.3 contact masking was never implemented.** `fetchOrders` and `fetchOrderById` returned full phone, email, `userIdentifier` and address to every role. The `orders.contact.reveal` capability gated nothing. **Customer PII was readable by STAFF on every order list call.** |

Two of these are live security findings, not hygiene: **the payout hold was inert**
and **customer PII was exposed to every role**. Both are fixed and tested in this
package.

The lesson for the remaining docs: a rule that passes its own fire/no-fire test
against a synthetic `ctx` proves the rule, not the wiring. The full-suite gate and
a read of each write site is what proves the event exists.

---

## "Done when" evidence (Doc 2 §9.1)

> Each rule in 7.2 has a test that fires it and a test that does not.

| Criterion | Evidence |
|---|---|
| Fire / not-fire pair per rule | `detection-rules.test.js` (17) plus a per-hook test file for every wired rule |
| Every action bound to the catalogue | `rules.js` uses `ACTIONS.*` for every literal; a rename fails at require time |
| Rules are pure | No rule imports Prisma; the evaluator supplies the read helpers |
| Read set is explicit | Each rule declares `needs()`; the evaluator materialises only those helpers |
| A rule that throws does not break the action | try/catch per rule; `privilege-probing`, `sale-integrity`, `login-detection` all assert the action still completes |
| Alerts go to managers, not the pharmacy | `push.sendToUsers(managerIds, …)`, never `sendToPharmacy` |
| Delivery failure is visible | `ALERT_DELIVERY_FAILED` with `channel` + `failedFor`; the shim reads `details`, and the test pins `details`-present / `after`-absent |
| Catalogue completeness | the `missingMeta` require-time guard fired during hook #1's first full run and named all 16 missing keys |
| Detection is best-effort | `FAIL_CLOSED` untouched — no `DETECTION_*`, not `ALERT_DELIVERY_FAILED`. A detection write can never roll back the action it observes |
| All 15 rules wired | see the table below |

## Rule wiring — final

| Rule | Mode | Where it fires |
|---|---|---|
| `brute_force` | inline | login failure, 8th attempt (reads `failedAttempts`) |
| `credential_stuffing` | inline | login failure, 10 distinct accounts from one `ipHash` in an hour |
| `new_device` | inline | `DEVICE_APPROVED` / `DEVICE_DENIED` (P-13 writes these) |
| `refresh_reuse` | inline | `SUSPICIOUS_TOKEN_REUSE` (P-04 writes it) |
| `off_hours` | inline | login and sale, against `OperatingHour` |
| `void_discount_abuse` | rollup | 15-min job over `Sale` rows |
| `stock_shrinkage` | inline + rollup | `adjustStock` / legacy PATCH; rollup over `StockAdjustment` |
| `price_manipulation` | inline | `changePrice` and the legacy PATCH path |
| `bulk_cancellation` | inline | `updateOrderStatus` (both cancel branches), `bulkUpdateOrderStatus` once per batch, `rejectOrder` |
| `privilege_probing` | inline | `requireCapability` / `requireAnyCapability` denial path, `throttle.hit` |
| `sale_integrity` | inline | `recordSale` on `TOTAL_MISMATCH` |
| `money_sensitive` | inline | role change, PIN reset, removal, bank change (already written) |
| `dormant_wakeup` | inline | successful login after 60+ inactive days |
| `payout_risk` | inline | `PAYOUT_INITIATED` / `PAYOUT_HELD` with the bank-change flags |
| `contact_harvesting` | inline | the new reveal endpoint, 30+ reveals in an hour |

**Fifteen of fifteen wired.** The fire/no-fire pair passes for each, and the
per-hook tests exercise the real write site, not only a synthetic ctx.

---

## What P-12 changed in production behaviour

Three changes are visible to users or to the money path. All are intended; all
should be flagged before the pilot.

1. **`be56bff` — payout paths consult the bank hold.** A pharmacy with a
   `BankChange` in REVIEW and no active destination will now have payouts **held**
   where they previously paid out of `Pharmacy.recipientCode`. Correct, but if any
   pharmacy has a change stuck in REVIEW from before this commit, their next payout
   does not arrive. Check the `BankChange` table for open REVIEW rows before the
   next payout cycle.
2. **Contact masking (hook #7).** STAFF and TECHNICIAN now see `0803***4567` and
   `***, Ikeja, Lagos` on every order list and detail. The reveal button is
   mobile-side work that does not exist yet, so until P-03-mobile ships it, a
   staff member who needs a number asks a manager. Tell the pilot pharmacies.
3. **Off-hours blocking is opt-in.** `staffOpeningHoursOnly` defaults to `false`,
   so nothing blocks today. Turning it on refuses STAFF and TECHNICIAN sign-ins
   outside `OperatingHour` with `403 OUTSIDE_OPERATING_HOURS` (after the credential
   check, so it is not an enumeration oracle).

## New environment variables

| Var | Default | Effect |
|---|---|---|
| `DETECTION_JOBS_ENABLED` | unset | when `'true'`, schedules `detection-rollup` (every 15 min) and `detection-digest` (08:00 Lagos). Both are idempotent and advisory-locked. |
| `DETECTION_REVOKE_ENABLED` | unset | when `'true'`, `privilege_probing` at 10 denied checks revokes every session for the user. The current request still returns 403; the next fails on `SESSION_REVOKED`. |

Both are env vars, not DB settings, so the rollback is a Render change, not a
deploy — appropriate for kill switches on auth and alerting.

## Owner actions

- [ ] Set `DETECTION_JOBS_ENABLED=true` when the rules are reviewed. Until then
      both jobs log "skipped" at boot and do nothing.
- [ ] Set `DETECTION_REVOKE_ENABLED=true` when ready to enforce the revoke ladder.
      Default off is deliberate — it kills sessions.
- [ ] **Check `BankChange` for open REVIEW rows** before the next payout cycle
      (see behaviour change #1).
- [ ] Tell pilot pharmacies about masked contact (change #2).
- [ ] No SQL to run. Ledger unchanged: `sec-03c`, `sec-03d`, `sec-05` local ✅ and
      Supabase ✅; nothing pending.
- [ ] Consider the product question behind `staffOpeningHoursOnly`: if STAFF
      legitimately arrive before opening to prep, never enable it. The doc leaves
      that to the pharmacy lead; the code supports either.

## Known limitations

- **`credential_stuffing` covers known accounts only.** Unknown-email failures
  have no `pharmacyId`, so `recentEvents` (pharmacy-scoped) cannot see them. The
  `auth_ip` middleware limiter is the defence for that case. Attempting to make
  `recentEvents` pharmacy-less would scan across tenants — deliberately not done.
- **`void_discount_abuse`'s discount arm is a stub.** The rule checks void rate
  and per-cashier void count; "cashier discounts above the pharmacy average"
  needs `SaleItem.discountKobo` aggregated, which the rollup does not do yet.
  Void detection works; discount-anomaly detection is a follow-up.
- **`contact_harvesting` reveals are counted per pharmacy, not per user.** A
  pharmacy with several pharmacists doing lookups could trip 30/hour. Fine at
  pilot volume; per-actor grouping is a one-line change if it misfires.
- **The digest marks the day even when nothing was sent** (quiet day, no managers,
  failed push). The guard is "we looked today", not "we sent today", so a push
  outage does not re-scan all day. The failure is recorded as
  `ALERT_DELIVERY_FAILED`, which the manager feed shows.
- **`off_hours` treats each day's `OperatingHour` row independently.** A
  22:00–02:00 row covers that evening only; a pharmacy open past midnight
  configures both days. Simpler than carrying the tail across, and it matches how
  the rows are stored.

## Hand-off to the Offline plan

P-12 adds no offline constraints beyond §9.7. Two notes:

- Replayed events carry `offline: true` and `clientAt` per `sec-02`; the detection
  rules read `AuditEvent` regardless, so a replayed sale is subject to
  `sale_integrity` and `off_hours` exactly as an online one. The digest may
  therefore report an offline batch the morning after sync — intended.
- `privilege_probing`'s revoke is **not** offline-safe: a revoked session discovered
  on replay is a `SESSION_REVOKED` the queue must surface, which §9.7.4 already
  requires.

## Hand-off to P-03-mobile

- **The Activity screen** (deferred from P-11) should render the `security.detection.*`
  summaries; `ACTION_META` covers all 15.
- **The contact reveal button** is mobile work: a tap on a masked number calls
  `POST /pharmacy/orders/:orderId/reveal-contact` and shows the full value. It
  needs `orders.contact.reveal`; STAFF do not have it, so the button should not
  render for them.
- **`OUTSIDE_OPERATING_HOURS`** is a new error code the app must handle: a clear
  message, not a generic permission error, and no retry.
- **`DETECTION_JOBS_ENABLED` and `DETECTION_REVOKE_ENABLED` do not affect the
  client.** The client reacts to `SESSION_REVOKED`, which it already does.

## What P-12 does not do

- **Guide B's outbox.** Delivery is best-effort try/catch with
  `ALERT_DELIVERY_FAILED` as the interim visibility. When the outbox lands, the
  digest and `alert.service` should send through it — a one-line change at each
  call site.
- **The Activity screen and the reveal button** — P-03-mobile.
- **Admin-side detection** (Docs 3) and **customer-side** (Doc 4). The mechanism
  is generic; the rules are pharmacy-scoped because the events are.

## Definition of done for P-12

Every rule in §7.2 fires on a real event and has a test that fires it and one that
does not; alerts reach every ACTIVE manager and never the whole pharmacy; a failed
delivery is itself visible; detection can never roll back the action it observes;
the five gaps it surfaced are fixed and tested. That holds. The pharmacy branch's
remaining §9.8 criteria are all mobile.