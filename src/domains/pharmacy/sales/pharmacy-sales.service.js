// src/domains/pharmacy/sales/pharmacy-sales.service.js
// P-09: recordSale is ONE transaction that:
//   1. idempotency check (replay or mismatch)
//   2. lock inventory rows FOR UPDATE (ascending medicationId)
//   3. server price from the DB, ignore client price/name
//   4. optional client total => TOTAL_MISMATCH if different
//   5. conditional decrement (0 rows => INSUFFICIENT_STOCK)
//   6. receiptNo from PharmacyCounter (gapless, in the same tx)
//   7. insert Sale + SaleItem + audit event (all in the same tx)
//
// fetchSales is unchanged from the pre-P-09 shape — it is still called by
// GET /sales and will be replaced in step 5.

const crypto = require('crypto');
const prisma = require('../../../core/database/prisma');
const repo = require('./pharmacy-sales.repository');
const { createAuditLog } = require('../../../utils/audit-logger');
const { ACTIONS } = require('../../../core/audit/catalogue');
const { CODES } = require('../../../core/errors/codes');

function appError(code, message, details) {
  const info = CODES[code] || CODES.SERVER_ERROR;
  const e = new Error(message || info.message);
  e.status = info.status;
  e.code = code;
  e.details = details;
  return e;
}

function toKobo(naira) {
  return Math.round(Number(naira) * 100);
}

function hashRequest(payload) {
  // Stable stringification: sort keys of each item, join deterministically.
  const items = payload.items
    .map((i) => `${i.medicationId}:${i.quantity}:${i.discount || 0}`)
    .sort()
    .join(',');
  const str = `${items}|${payload.paymentMethod}|${payload.total ?? ''}`;
  return crypto.createHash('sha256').update(str).digest('hex');
}

async function recordSale({ actor, pharmacyId, payload, idempotencyKey }) {
  const cashierId = actor.id;
  const requestHash = idempotencyKey ? hashRequest(payload) : null;

  return prisma.$transaction(async (tx) => {
    // 1. Idempotency check (only if a key was sent)
    if (idempotencyKey) {
      const existing = await repo.findSaleByIdempotencyKey(tx, pharmacyId, cashierId, idempotencyKey);
      if (existing) {
        if (existing.requestHash === requestHash) {
          return { sale: existing, replayed: true };
        }
        throw appError('IDEMPOTENCY_MISMATCH', null, { saleId: String(existing.id) });
      }
    }

    // 2. Lock inventory rows in ascending medicationId order
    const medicationIds = payload.items.map((i) => i.medicationId);
    const inventory = await repo.lockInventoryRows(tx, pharmacyId, medicationIds);
    const inventoryById = new Map(inventory.map((r) => [r.medicationId, r]));

    // 3. Server price, validate each line
    const lines = [];
    let subtotalKobo = 0;
    let discountKobo = 0;

    for (const item of payload.items) {
      const row = inventoryById.get(item.medicationId);
      if (!row) throw appError('NOT_FOUND', `Medication ${item.medicationId} not in inventory`);
      if (row.stock === null || row.stock < item.quantity) {
        throw appError('INSUFFICIENT_STOCK', null, { medicationId: item.medicationId });
      }
      if (row.expiryDate && new Date(row.expiryDate) < new Date()) {
        throw appError('VALIDATION_ERROR', `Medication ${item.medicationId} is expired`);
      }
      // Rx guard — shadow mode; enforcement depends on pos.sell.rx capability
      // and Pharmacy.pharmacyType. The route layer passes `actor` with
      // capabilities resolved; for now check the capability set.
      if (row.prescriptionRequired && !actor.capabilities.includes('pos.sell.rx')) {
        throw appError('FORBIDDEN_CAPABILITY', `Prescription required for ${row.name}`);
      }

      const unitPriceKobo = toKobo(row.price);
      if (unitPriceKobo <= 0) {
        throw appError('VALIDATION_ERROR', `Medication ${item.medicationId} has no price`);
      }
      const lineDiscountKobo = toKobo(item.discount || 0);
      if (lineDiscountKobo > 0 && !actor.capabilities.includes('pos.discount')) {
        throw appError('FORBIDDEN_CAPABILITY', 'You cannot apply discounts');
      }
      const lineTotalKobo = (unitPriceKobo - lineDiscountKobo) * item.quantity;
      if (lineTotalKobo < 0) {
        throw appError('VALIDATION_ERROR', 'Discount exceeds line price');
      }

      subtotalKobo += unitPriceKobo * item.quantity;
      discountKobo += lineDiscountKobo * item.quantity;
      lines.push({
        medicationId: item.medicationId,
        quantity: item.quantity,
        unitPriceKobo,
        discountKobo: lineDiscountKobo * item.quantity,
        lineTotalKobo,
        nameSnapshot: row.name,
      });
    }

    const totalKobo = subtotalKobo - discountKobo;

    // 4. Optional client total — integrity check
    if (payload.total != null && toKobo(payload.total) !== totalKobo) {
      // Write the mismatch audit, then throw (tx rolls back — the audit row is
      // lost unless we write it outside the tx; the current contract writes it
      // outside on failure, so this is intentional: we log a mismatch on every
      // 409 and the audit-event write for the 409 happens in the catch block).
      throw appError('TOTAL_MISMATCH', null, {
        expected: totalKobo / 100,
        received: Number(payload.total),
      });
    }

    // 5. Conditional decrement per line (inside the tx; row lock already held)
    for (const line of lines) {
      const changed = await repo.decrementStockConditional(tx, pharmacyId, line.medicationId, line.quantity);
      if (changed === 0) {
        throw appError('INSUFFICIENT_STOCK', null, { medicationId: line.medicationId });
      }
    }

    // 6. Receipt number
    const receiptNo = await repo.claimReceiptNumber(tx, pharmacyId);

    // 7. Insert Sale + SaleItem
    const sale = await repo.createSaleWithItems(tx, {
      pharmacyId,
      cashierId,
      receiptNo,
      paymentMethod: payload.paymentMethod,
      totalKobo,
      discountKobo,
      idempotencyKey,
      requestHash,
    }, lines);

    // 8. Audit event, in the same tx
    await createAuditLog({
      action: ACTIONS.POS_SALE_CREATED,
      entityType: 'Sale',
      entityId: sale.id,
      pharmacyId,
      details: {
        receiptNo,
        totalKobo,
        lineCount: lines.length,
        cashierId,
      },
      tx,
    });

    // 9. Shadow-mode event when no idempotency key was sent
    if (!idempotencyKey) {
      try {
        await createAuditLog({
          action: ACTIONS.POS_NO_IDEMPOTENCY_KEY,
          entityType: 'Sale',
          entityId: sale.id,
          pharmacyId,
          details: { cashierId },
        });
      } catch (_) { /* best effort */ }
    }

    return { sale, replayed: false };
  });
}

// Unchanged from the pre-P-09 shape — GET /sales calls this today and the
// shape stays the same until step 5. Kept here so the P-09 diff is a single
// replacement, not a split.
async function fetchSales(pharmacyId, where, orderBy, skip, take) {
  const [rows, total] = await Promise.all([
    repo.findSales(pharmacyId, where, orderBy, skip, take),
    repo.countSales(pharmacyId, where),
  ]);
  return { rows, total };
}

module.exports = { recordSale, fetchSales };