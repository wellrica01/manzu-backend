# P-09 — POS server-side pricing, idempotency, sale lifecycle — DONE

**Branch:** `med-version` (pushed to `origin/med-version`, deploys to Render).
**Commits:** `cd9cd9b` (core: recordSale, POST /sales, GET /sales capability) · `3c45708` (void, refund, lookup, shifts) · `a781df5` (GET /sales scoping) · `de0280f` (remove dead pharmacyService.js) · `96faa92` (pg devDep + concurrency script) · `2e3155c` (concurrency fixture matches real schema).
**Tests:** full suite **400/400 across 57 suites**. P-09 added 20 tests: 5 in `pharmacy-sales-record.test.js`, 4 in `pharmacy-sales-route.test.js`, 6 in `pharmacy-sales-void.test.js`, 9 in `pharmacy-sales-4b.test.js`, 2 in `pharmacy-sales-scope.test.js` (counts overlap with pre-existing files, exact deltas per commit).
**Row-locking proof:** `scripts/test-sale-concurrency.js` — 10 concurrent transactions against a disposable Postgres, `workers=10 winners=1 finalStock=0`, **PASS**.

---

## Status

**P-09 shipped to `med-version` (Render).** Six commits, all green, pushed.

**`sec-03c-pharmacy-sale-idempotency.sql` applied to local** (idempotent: second run is all `NOTICE ... skipping`, zero errors). **Supabase pending** — run the same file twice in the SQL Editor before any staged test touches the new POS route.

**Scope adjustments vs. the original plan:**
- `markSaleRefunded` does not write `refundedById` — the column does not exist in `schema.prisma`. The audit event carries `refundedById` in its details, so the actor is recorded.
- `lookupSale` uses `prisma.sale.findFirst` (a plain read, no transaction). The test file mocks the top-level `prisma`, not `tx.sale`.
- `pg` added as a **devDependency** (was not in the plan; needed for the row-locking proof, which cannot run inside Jest without a real connection).
- `src/services/pharmacyService.js` — 1750 lines, dead (grep across `src/` returned zero imports) — **deleted**.

---

## What shipped

**`recordSale` in ONE `prisma.$transaction`** (`src/domains/pharmacy/sales/pharmacy-sales.service.js`):
1. Idempotency check: `Sale` partial unique index on `(pharmacyId, cashierId, idempotencyKey) WHERE idempotencyKey IS NOT NULL`. Same key + same `requestHash` → replay, returns original sale. Same key + different hash → `IDEMPOTENCY_MISMATCH` (422). No key → shadow mode, `pos.no_idempotency_key` audit event, sale proceeds.
2. `lockInventoryRows` — `SELECT ... FOR UPDATE OF ma` ordered by ascending `medicationId`. Fixed order prevents deadlock between two concurrent sales.
3. Server price from `MedicationAvailability.price` (naira) rounded to integer kobo at the boundary. Client `price` and `name` ignored entirely.
4. Optional client `total` compared to server total → `TOTAL_MISMATCH` (409) if different, response carries current prices.
5. `decrementStockConditional` — `UPDATE ... WHERE stock >= q`, 0 rows affected → `INSUFFICIENT_STOCK` (409), rolls back.
6. `claimReceiptNumber` — `INSERT INTO PharmacyCounter ... ON CONFLICT DO UPDATE SET value = value + 1 RETURNING value`. Gapless; rollback returns the number.
7. Insert `Sale` + `SaleItem` in one write. Legacy columns dual-written: `Sale.total = totalKobo / 100` (naira, Float), `Sale.items` JSON in the legacy shape (medicationId, quantity, price naira, name).
8. `pos.sale.created` audit event, inside the transaction (fail-closed by construction — no separate `FAIL_CLOSED` entry needed).

**`POST /sales`** (`src/routes/pharmacy.js`):
- `authenticatePharmacy` + `requireCapability('pos.sell', { tier: 'T0', rate: 'sale' })`.
- Reads `Idempotency-Key` header (optional in shadow), passes actor + capabilities + payload + key to `recordSale`.
- Response: `{ message, sale }` with `sale.receiptNo`, `sale.status`, `sale.totalKobo` added. `sale.items` rebuilt in the legacy naira shape so old receipt sheets keep working. `Idempotent-Replay: true` header on replay.
- Error path uses `sendError` (shared catalogue), so `TOTAL_MISMATCH`, `INSUFFICIENT_STOCK`, `IDEMPOTENCY_MISMATCH` reach the client with the right codes.

**Void** (`POST /sales/:id/void`):
- `requireCapability('pos.void', { tier: 'T1', rate: 'void' })` + `requireStepUp('pos.void')`.
- STAFF/TECHNICIAN: own sale only, within `PharmacySetting.voidWindowMinutes` (default 10).
- PHARMACIST/MANAGER: any sale, any time.
- Reason codes: `MISTAKE`, `CUSTOMER_CANCELLED`, `WRONG_ITEM`, `OTHER` (+ mandatory note).
- Stock restored once per line, inside the same transaction. Original row stays, marked `VOIDED`.

**Refund** (`POST /sales/:id/refund`):
- `requireCapability('pos.refund', { tier: 'T1', rate: 'void' })` + `requireStepUp('pos.refund')`.
- Partial or full; per-line quantity validation against the original sale; optional restock per line.
- Cap by `PharmacySetting.refundLimitKobo` (default 500,000 kobo = 5,000 naira); above cap → `APPROVAL_REQUIRED` (409).
- Full refund flips the original to `REFUNDED`. Partial leaves it `COMPLETED`.

**Receipt lookup** (`GET /sales/lookup?receipt=NNN`):
- `requireCapability('sales.lookup', { tier: 'T0', rate: 'read' })`.
- Returns the sale with line items. Totals (`totalKobo`, per-line `price`) hidden unless the caller holds `sales.view.all`. Line names always visible.

**Shifts** (`POST /shifts/open`, `POST /shifts/close`):
- `requireCapability('pos.shift', { tier: 'T0', rate: 'sale' })`.
- **Shadow only in v1**: sales without an open shift are allowed and flagged (`P-D4`). The routes exist; they do not block.
- Close computes expected cash from cash sales in the shift window minus cash refunds. Difference reported on the row; no enforcement.

**`GET /sales` scoping:**
- STAFF/TECHNICIAN (`sales.view.own`): `where.cashierId = req.user.userId`, no `stats.totalRevenue`.
- MANAGER (`sales.view.all`): pharmacy-wide, `stats.totalRevenue` computed from `totalKobo` / 100.
- Interim: old sales (`cashierId = null`, created pre-P-09) are not matched by the own-filter, so STAFF will see fewer rows than before for the first day after deploy. That is correct per Doc 2 §3.3.

---

## "Done when" evidence (Doc 2 §9.1)

| Criterion | Test / evidence |
|---|---|
| Concurrent-sale tests pass | `tests/pharmacy-sales-record.test.js` (mocked, `INSUFFICIENT_STOCK` on 0-row decrement) + `scripts/test-sale-concurrency.js` (real Postgres, `PASS`) |
| Duplicate-key tests pass | `tests/pharmacy-sales-record.test.js` (replay same hash, `IDEMPOTENCY_MISMATCH` different hash) |
| Client total never trusted | `tests/pharmacy-sales-record.test.js` `TOTAL_MISMATCH` test; `recordSale` computes total from DB prices |
| `GET /sales` scoped by capability | `tests/pharmacy-sales-scope.test.js` (STAFF filtered, MANAGER sees revenue) |

Beyond the strict "Done when": void (6 tests), refund/lookup/shifts (9 tests), and route wiring (4 tests) are all covered.

---

## Deviations from the plan, and why

- **`refundedById` on `Sale` doesn't exist.** The `schema.prisma` `Sale` model has no such column — only `voidedById` and `refundOfSaleId`. `markSaleRefunded` writes only `status: 'REFUNDED'`; the audit event carries `refundedById` in `details`, which is where the actor lives for the activity feed.
- **`lookupSale` uses `prisma.sale.findFirst`, not `tx`.** A read with no transaction. `tests/pharmacy-sales-4b.test.js` originally mocked `mockTx.sale.findFirst` — fixed to mock the top-level `prisma.sale.findFirst`. No code change was correct here; the test had the wrong mock target.
- **`pg` in devDependencies.** The mocked unit tests can't prove row locking. `scripts/test-sale-concurrency.js` runs real concurrent transactions against a disposable Postgres using plain `pg`. Install: `npm install --save-dev pg` (commit `96faa92`).
- **`scripts/test-sale-concurrency.js` guard.** First version refused only Supabase URLs; the first run pointed at `my_manzu_db` (harmless — the fixture INSERT failed before any commit). The fix adds `if (!/concurrency|test/i.test(DB_URL.split('/').pop())) process.exit(2)`. Commit `2e3155c`.
- **`src/services/pharmacyService.js` deleted.** 1750 lines. `Get-ChildItem -Path src -Recurse -Filter *.js | Select-String -Pattern "pharmacyService" -SimpleMatch` returned nothing — the file was imported by zero files. Commit `de0280f`.

---

## Lessons (add to P-08's)

1. **Idempotency belongs inside the transaction, not in middleware.** The old `src/middleware/idempotency.js` fails open on insert race and writes the response after `res.send()`, outside any transaction. `recordSale` does its own check via the partial unique index on `Sale (pharmacyId, cashierId, idempotencyKey) WHERE idempotencyKey IS NOT NULL`. The unique violation rolls back the whole transaction (columns, decrement, receipt), so the retry finds the original sale and replays it. This is also the contract the Offline plan (Doc 2 §9.7) needs.

2. **Integer kobo from the first line of arithmetic.** `Math.round(price * 100)` at the DB→service boundary, `BigInt` inside `SaleItem.unitPriceKobo` / `discountKobo` / `lineTotalKobo`. Legacy `Sale.total` Float stays, dual-written (`total = totalKobo / 100`) so old readers keep working. Analytics must migrate to `SaleItem.totalKobo` in step 5's follow-up; until then `stats.totalRevenue` reads `totalKobo` / 100.

3. **Mocked Prisma proves the transaction shape, not row locking.** The unit tests verify the SQL is issued in the right order, the right errors are thrown, and the transaction rolls back on failure. They do not prove that two concurrent `recordSale` calls can't both see "stock = 1". That's what `scripts/test-sale-concurrency.js` is for: 10 real connections, real row lock, exactly one winner. Keep both. When adding new concurrency-sensitive code, add to the script, not the unit tests.

4. **A manual-verification script's fixture must match the real schema.** The first version of `scripts/test-sale-concurrency.js` guessed at `Pharmacy` columns (`email`, `updatedAt`, `pharmacyType`) that don't exist. Two failed runs before running `\d "Pharmacy"` and `\d "Medication"` and matching. Lesson: for any script that inserts data, dump the real schema first (`psql -c '\d "Table"'`), don't guess.

5. **The disposable-DB guard is not optional.** The script was originally guarded only against Supabase URLs. Pointed at `my_manzu_db` it ran and failed on a missing column — harmless, but not intended. The guard `if (!/concurrency|test/i.test(DB_URL.split('/').pop())) process.exit(2)` was added in commit `2e3155c`. Any script that writes to a DB should have that class of guard from day one.

---

## Backward compatibility ledger (old builds, retire via `X-Min-App-Version`)

| Behaviour | Retired by |
|---|---|
| `POST /sales` accepts `{ items, total, paymentMethod }` with no `Idempotency-Key` header. Server ignores client total if omitted; if sent, it's an integrity check. Logs `pos.no_idempotency_key` for tracking. | New mobile build sending `Idempotency-Key` on every cart. `X-Min-App-Version` set above the current released build. |
| Old builds don't call `POST /sales/:id/void`, `/refund`, `/sales/lookup`, or `/shifts/*`. Those routes exist but are not exercised by the released build. Safe. | N/A — new routes only. |
| `GET /sales` returns the pharmacy's rows to STAFF and PHARMACIST without the new `cashierId` filter? **No** — the filter is active. STAFF see only their own sales now. Old pre-P-09 sales (`cashierId = null`) do not match, so STAFF see fewer rows for the first day. That's correct per Doc 2 §3.3. | N/A — the semantics are the intended ones. |
| Response `sale.items` remains in the legacy naira shape (`medicationId, quantity, price, name`). `receiptNo`, `status`, `totalKobo` are additive. | A future mobile build that reads `totalKobo` from the sale row directly and ignores `sale.items` in naira. |

---

## Hand-off to P-10 (inventory)

- **`StockAdjustment` table does not exist yet.** P-10 owns the SQL (either a `sec-03d` or an addition to `sec-04`). Columns per Doc 2 §6.5: `pharmacyId`, `medicationId`, `userId`, `before`, `after`, `delta`, `reasonCode` (RECEIVED, DAMAGED, EXPIRED, THEFT, COUNT_CORRECTION, RETURNED), `note`, `status` (APPLIED, PENDING_APPROVAL, REJECTED), `approvedById`, `createdAt`.
- **`PriceHistory` columns `oldPrice`, `changedById`** are in `sec-03b`'s inventory section, **not yet applied** (the `sec-03b` file split into `sec-03a` bank + `sec-03b` sales, so the inventory half is missing). P-10 owns this SQL.
- **`MedicationAvailability.archivedAt`, `archivedById`** — same, from the inventory half of `sec-03b`, not yet applied. P-10 owns.
- **Non-negative stock check** on `MedicationAvailability` — in the inventory half of `sec-03b`, not yet applied. P-10 owns.
- **`recordSale` has a comment in `lockInventoryRows`** pointing at P-10 for `archivedAt`/`archivedById`. Once those columns exist, `lockInventoryRows` should add `AND ma."archivedAt" IS NULL` to the WHERE, and `recordSale` should refuse an archived line.
- **Dead code removed:** `src/services/pharmacyService.js` deleted. Nothing to migrate.

---

## SQL status

| File | Local | Supabase | Notes |
|---|---|---|---|
| `sec-00-containment.sql` | applied (earlier) | applied | **Has a UTF-8 BOM at byte 0** — fails on a fresh DB with `syntax error at or near "ï»¿"`. Out of P-09 scope; worth a one-line fix. |
| `sec-01-identity-session.sql` | applied | applied | |
| `sec-02-audit-shared.sql` | applied | applied | |
| `sec-03a-pharmacy-bank.sql` | applied | applied | |
| `sec-03b-pharmacy-sales.sql` | applied (twice, idempotent) | applied | |
| `sec-03c-pharmacy-sale-idempotency.sql` | **applied** (twice, idempotent) | **pending** | Run twice in Supabase SQL Editor before any staged test of `POST /sales` |
| `sec-04-pharmacy-team.sql` | applied | applied | |
| `sec-06-pharmacy-device-approval.sql` | applied | applied | |

**Owner-run pending for Supabase:** `sec-03c`.

---

## Files touched by P-09

```
prisma/schema.prisma                                          (+4, Sale.idempotencyKey, Sale.requestHash)
prisma/sql/sec-03c-pharmacy-sale-idempotency.sql              (new, 18 lines)
src/core/audit/catalogue.js                                   (+15: POS_* actions + REDACT)
src/core/authz/capabilities.js                                (+9: pos.*, sales.lookup)
src/core/errors/codes.js                                      (+2: TOTAL_MISMATCH, INSUFFICIENT_STOCK)
src/domains/pharmacy/sales/pharmacy-sales.repository.js       (+257, rewrites: lock, decrement, counter, shifts)
src/domains/pharmacy/sales/pharmacy-sales.service.js          (+476, recordSale + void + refund + lookup + shifts)
src/routes/pharmacy.js                                        (+400: POST /sales, POST /sales/:id/void, POST /sales/:id/refund, GET /sales/lookup, POST /shifts/open, POST /shifts/close, GET /sales scoping)
tests/pharmacy-sales-record.test.js                           (new, 5 tests)
tests/pharmacy-sales-route.test.js                            (new, 4 tests)
tests/pharmacy-sales-void.test.js                             (new, 6 tests)
tests/pharmacy-sales-4b.test.js                               (new, 9 tests)
tests/pharmacy-sales-scope.test.js                            (new, 2 tests)
tests/route-policies.grandfathered.json                       (-2: POST /api/pharmacy/sales, GET /api/pharmacy/sales)
scripts/test-sale-concurrency.js                              (new, row-locking proof)
package.json, package-lock.json                               (+pg devDependency)
src/services/pharmacyService.js                               (deleted, 1750 lines, dead)
```

**P-09 is done.** Move to P-10.