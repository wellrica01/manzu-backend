# P-10 — Inventory integrity. Done.

## Commits
- `9d1cffc` — SQL (`sec-03d`), schema (`StockAdjustment`, three columns), capabilities, catalogue, codes
- `6763f3c` — repository helpers
- `f908271` — 2b-1: stock movements (receive, adjust, approval)
- `95a9452` — 2b-2: price, archive, legacy PATCH rewrite
- `5229689` — step 3: six routes capability-gated, per-field dispatch, archive

## "Done when" evidence (Doc 2 §9.1)
> No stock or price change without an actor, reason and history row; delete is archive.

| Criterion | Evidence |
|---|---|
| Actor + reason + history on every stock move | `StockAdjustment` row per change; `receiveStock` / `adjustStock` in `pharmacy-medications.service.js`; `tests/pharmacy-medications-route.test.js` |
| Actor + history on every price edit | `PriceHistory.oldPrice` + `changedById`; `changePrice`; price test |
| Delete is archive | `DELETE /medications/:id` sets `archivedAt` / `archivedById`; archive test |
| Non-negative stock | DB CHECK `MedicationAvailability_stock_nonneg`, validated on local; `UPDATE ... SET stock = -1` rejected with the exact constraint error |

## Local SQL proof (`sec-03d`)
- Day-0 count: `0` negatives
- Two `psql -f` runs: first created all objects, second all `NOTICE ... skipping`, exit `0`
- `VALIDATE CONSTRAINT`: `ALTER TABLE`, `convalidated = t`
- Negative `UPDATE`: rejected — `new row ... violates check constraint "MedicationAvailability_stock_nonneg"`

**Supabase: `sec-03d` still pending** (run twice, then `VALIDATE`). `sec-03c` from P-09: confirm run status.

## Backward-compat ledger
- Old builds `PATCH /medications/:id` with absolute `stock` → server converts to delta + `StockAdjustment` row (reason `COUNT_CORRECTION`), shadow-compatible. Retires at the `X-Min-App-Version` that gates absolute stock writes.
- `tests/pharmacy-medications-legacy-patch.test.js` covers this path.

## Lessons
1. **Per-field dispatch** — route-level `requireCapability` for the lowest common cap, `checkCapability` helper inside the handler for per-field decisions (`inventory.receive` / `inventory.adjust` / `inventory.price.edit` / `inventory.edit`). This is the reusable pattern for any PATCH that touches fields with different caps.
2. **Legacy absolute-PATCH conversion** is the seam that keeps old mobile builds working without weakening the new rules — same shape as P-09's no-idempotency-key shadow.
3. **Windows PowerShell quoting** — `psql -c '<sql with "ident">'` strips the double quotes before `psql` sees them. Use `Set-Content` + `psql -f` for any ad-hoc query with quoted identifiers. The header file (`sec-03d`) is fine because `-f` reads verbatim.
4. **`MedicationAvailability` is keyed by `(pharmacyId, medicationId)`**, not a surrogate `id` — test SQL against this table must use the composite key or `ctid`.

## Hand-off to P-11
- Activity feed's **Inventory** category (§7.1) reads `StockAdjustment` and `PriceHistory` directly.
- The four `inventory.*` audit events are already written by the service layer, so P-11 only queries — no new writes to add.
- The feed's **actor / severity** indexes from `sec-05` apply unchanged.

## Hand-off to P-12
- Detection rules §7.2 that read inventory:
  - **Stock shrinkage** — negative adjustments above a threshold per day (query `StockAdjustment` where `delta < 0` and `status = 'APPLIED'`)
  - **Price manipulation** — change over `priceChangeCapPct` or to zero (query `PriceHistory` where `oldPrice` and `price` differ by > cap)
  - Both are already written inline by the service; P-12 adds the threshold evaluation + alert delivery.