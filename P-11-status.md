# P-11 — Activity feed. Done (backend).

## Commits
- `51422b2` — step 1: `sec-05` indexes + `PharmacySetting.lastDigestOn`, activity capabilities
- `77088c5` — step 3: activity feed routes, `requireAnyCapability`, policy registry, mock parity
- `bb98ce1` — step 2 + 4: service (with two fixes), service/route/summary tests
- (this commit) — status doc

## "Done when" evidence (Doc 2 §9.1)
> Manager sees what each person did today; cursor feed fast on a large table.

| Criterion | Evidence |
|---|---|
| Manager sees what each person did today | `GET /api/pharmacy/activity` returns the feed; `GET /api/pharmacy/activity/summary?actor=&date=` returns per-staff drill-down (sales count/value, voids, discounts, adjustments, last active) |
| Cursor feed, bounded | `listActivity` cursor-paginates on `(occurredAt DESC, id DESC)`, `limit` capped at 50; `tests/pharmacy-activity-service.test.js` round-trips the cursor and rejects garbage |
| Capability scoping | `self.activity` forces `actorId = caller` and ignores `?actor=`; `activity.view` honours it. `buildWhere` tested both branches, route test proves it end-to-end |
| Read-only (never trusts a caller param) | `buildWhere` is the single scoping point; the route handler passes `req.query.actor` straight through, and the service decides based on `roleHasCapability(actor.role, 'activity.view')` |
| Every event has a one-line summary | `ACTION_META` covers every `ACTIONS` entry; require-time assertion + `pharmacy-activity-service.test.js` completeness test |
| Security overview | `GET /api/pharmacy/activity/security/overview` — five counters: old-PIN-hash users, dormant users, stale devices, pending bank changes, open critical alerts |
| Report a problem | `POST /api/pharmacy/activity/events/report` — writes `security.reported` (`warning`, `visibility: pharmacy`), best-effort (not `FAIL_CLOSED`) |

**Full suite: 64 suites, 461 tests, green** (was 61/427 before P-11; +34 tests across three new files).

## Routes shipped (Doc 2 §7.1)

| Route | Capability | Tier | Rate |
|---|---|---|---|
| `GET /api/pharmacy/activity` | `activity.view` OR `self.activity` | T0 | read |
| `GET /api/pharmacy/activity/summary` | `activity.view` | T0 | read |
| `GET /api/pharmacy/activity/security/overview` | `activity.view` | T0 | read |
| `POST /api/pharmacy/activity/events/report` | `self.report` | T0 | device |

Mounted from `src/routes/pharmacy.js` via `router.use('/activity', activityRouter)`. Router file is `src/routes/pharmacy-activity.js`, added to `policy-registry.MOUNTS` so the CI route-policy test walks it.

## Two service bugs found by tests (fixed in `bb98ce1`)

1. **`new PrismaClient()` in the service** — the service instantiated its own Prisma client, so `jest.mock('../src/core/database/prisma', ...)` didn't intercept. Fixed: `const prisma = require('../../../core/database/prisma')`. This matches Doc 1's F2 rule ("never `new PrismaClient()` in app code") and the P-10 service pattern.
2. **`UserDevice` query used the wrong columns** — `securityOverview` queried `userId` / `lastSeenAt`, but the model is `actorType` (string) + `actorId` (int) + `lastSeenAt`. Fixed to `actorType: 'pharmacy_user'`, `actorId: { in: activeUserIds }`, `revokedAt: null`. The `lastSeenAt` column existed all along; the generated Prisma client was stale (fix: `npx prisma generate`).

## Local SQL proof (`sec-05`)

- Two `psql -f` runs: first created the two `AuditEvent` indexes and the `PharmacySetting.lastDigestOn` column, second all `NOTICE ... skipping`, exit `0`
- `information_schema.columns` confirmed `lastDigestOn | date`
- `pg_indexes` confirmed both `AuditEvent_pharm_actor_idx` and `AuditEvent_pharm_sev_idx`

**Supabase: `sec-05` still pending** (run twice, then the same two verification queries). `sec-03d` from P-10 also still pending on Supabase.

## Backward-compat ledger
- No backward-compat shims in P-11 — the four routes are new, so old builds simply don't call them.
- The mobile Activity screen is **deferred to P-03-mobile** (see hand-off below), so no client is on these routes yet.

## Lessons

1. **Test-mock parity is mandatory.** Five existing test files mock `require-capability` with only `{ requireCapability }`. Adding `requireAnyCapability` to the real module broke all five at module-load time (`TypeError: requireAnyCapability is not a function`) — not at assertion time, so the failures were "suite failed to run", not "test failed". Fix: add `requireAnyCapability` to every mock factory. **Future middleware additions to `require-capability.js` must update all five mock sites in the same PR.**
2. **`prisma generate` is a step, not an afterthought.** Adding a field to `schema.prisma` without regenerating the client leaves the runtime client stale — the Prisma validation error lists the *generated* columns, not the schema's, which is confusing. Rule: after any `schema.prisma` edit, `npx prisma generate` before running tests.
3. **`mockResolvedValueOnce` chains are fragile in `Promise.all`.** `summariseActivity` runs five queries in a `Promise.all`; two of them hit `prisma.sale.aggregate`. `mockResolvedValueOnce` chains depend on call order per mock, not on `Promise.all` order. Use defaults in `beforeEach` + one `mockResolvedValue` override per test.
4. **`UserDevice` uses the shared actor model.** `actorType: 'pharmacy_user'` + `actorId: <userId>`, not a `userId` foreign key. Any query against `UserDevice` must filter on both.

## Hand-off to P-12 (detection rules)

- Every event P-12's rules need is **already written** by P-01/P-02/P-04/P-05/P-06/P-07/P-08/P-09/P-10. P-12 adds **threshold evaluation on top of the existing events**, not new writes — except the alert-delivery-failure path (`alert.delivery.failed`), which already exists in the catalogue.
- `ACTION_META` in `pharmacy-activity.service.js` is the source of truth for an event's default category/severity. P-12's detection module should read `ACTION_META[action].severity` rather than duplicating the severity list — one list to maintain, not two.
- The feed's `(pharmacyId, actorId, occurredAt DESC)` and `(pharmacyId, severity, occurredAt DESC)` indexes from `sec-05` are what P-12's rules will use for "3 `FORBIDDEN_CAPABILITY` in 10 minutes by one user" (§7.2's privilege-probing rule).
- P-12's alerts route to managers via the existing push sender; the digest cron is P-11's (§7.1 "Alert delivery"), but P-12 is where the threshold → alert mapping lands.

## Hand-off to P-03-mobile (and the deferred Activity screen)

- P-11's **step 5 (mobile Activity screen) is deferred** to P-03-mobile. The screen uses the same `useCan` hook P-03 introduces; building it on a local shim now would need rewriting when P-03 lands.
- The screen when built: Activity list (cursor-paginated), filters by category/severity/actor (actor filter visible only with `activity.view`), drill-down on tap, "Report a problem" button on any event, security overview card for managers.
- P-11 backend is **done and safe to ship alone** — no mobile build is required for the routes to exist; old builds don't call them.

## Hand-off to the Offline plan

- Activity feed is **read-only**; no offline concerns. Replayed events carry `offline: true` per Doc 2 §9.7.10, and the feed shows them with the device capture time (`AuditEvent.clientAt` from `sec-02`), so a late sale is distinguishable from a suspicious one.
- No changes to P-11 needed for offline.

## What P-11 does not do (and is not supposed to)

- **Detection rules** — P-12.
- **Daily digest cron** — the column (`PharmacySetting.lastDigestOn`) and the catalogue action (`alert.delivery.failed`) are in place, but the cron itself ships with P-12 alongside the detection rules it digests. P-11 provides the feed; P-12 provides the "what to alert on".
- **Mobile screen** — deferred to P-03-mobile (above).
- **Activity export (12 months)** — `activity.export` capability exists, but the export route ships with P-17 (or as a follow-up) since Doc 2 §7.1 groups it with the web portal work. The feed's 90-day UI retention is implicit — no `DELETE`, the retention policy is a later doc (§7.1 "Retention is out of scope until decided with counsel").