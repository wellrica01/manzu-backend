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
const { evaluateInline } = require('../../../core/detection/evaluator');
const alert = require('../detection/alert.service');
const { CODES } = require('../../../core/errors/codes');
const { isWithinOperatingHours } = require('../profile/operating-hours');
const settingsService = require('../settings/settings.service');
const { canPharmacyAccessMedication } = require('../../../utils/medicationAccessControl');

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

  // V4: pharmacy policy is static config; read it before the tx.
  const [pharmacy, saleSettings] = await Promise.all([
    prisma.pharmacy.findUnique({
      where: { id: pharmacyId },
      select: { pharmacyType: true },
    }),
    settingsService.getSettings(pharmacyId),
  ]);
  if (!pharmacy) throw appError('NOT_FOUND', `Pharmacy ${pharmacyId} not found`);
  const pharmacyType = pharmacy.pharmacyType;
  const discountCapPct = Number(saleSettings.discountCapPct);

    const saleResult = await prisma.$transaction(async (tx) => {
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
      // V4a: prescription items need the capability AND a pharmacy type that
      // may dispense. canPharmacyAccessMedication is the canonical helper
      // (utils/medicationAccessControl.js). Shadow mode until PCN rules are
      // confirmed: warn, allow. Flip POS_RX_PMV_ENFORCE=1 to refuse.
      if (row.prescriptionRequired) {
        if (!actor.capabilities.includes('pos.sell.rx')) {
          throw appError('FORBIDDEN_CAPABILITY', `Prescription required for ${row.name}`);
        }
        const allowed = canPharmacyAccessMedication(pharmacyType, {
          regulatoryClass: null,
          prescriptionRequired: true,
          restrictedTo: null,
        });
        if (!allowed) {
          if (process.env.POS_RX_PMV_ENFORCE === '1') {
            throw appError('FORBIDDEN_CAPABILITY', `This pharmacy type may not dispense ${row.name}`);
          }
          console.warn(`POS_RX_PMV_ATTEMPT pharmacy=${pharmacyId} type=${pharmacyType} med=${item.medicationId}`);
        }
      }

      const unitPriceKobo = toKobo(row.price);
      if (unitPriceKobo <= 0) {
        throw appError('VALIDATION_ERROR', `Medication ${item.medicationId} has no price`);
      }
      // V4b: discount is capability + cap + reason code. The cap comes from
      // PharmacySetting (default 0 for non-managers); it was already exposed
      // to the client in actor.limits, enforce it server-side here.
      const lineDiscountKobo = toKobo(item.discount || 0);
      if (lineDiscountKobo > 0) {
        if (!actor.capabilities.includes('pos.discount')) {
          throw appError('FORBIDDEN_CAPABILITY', 'You cannot apply discounts');
        }
        if (!item.reasonCode) {
          throw appError('VALIDATION_ERROR', 'A reason code is required for a discount');
        }
        const pct = unitPriceKobo > 0 ? (lineDiscountKobo / unitPriceKobo) * 100 : 0;
        if (pct > discountCapPct) {
          throw appError('FORBIDDEN_CAPABILITY', `Discount exceeds the pharmacy cap of ${discountCapPct}%`);
        }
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
  }).catch(async (err) => {
    // Gap fix (P-09): the catalogue knows POS_TOTAL_MISMATCH but nothing
    // wrote it. Best-effort, outside the tx so the rollback cannot erase it.
    // Detection hook #2 rides on the same event. Neither may mask the 409.
    if (err && err.code === 'TOTAL_MISMATCH') {
      try {
        await createAuditLog({
          action: ACTIONS.POS_TOTAL_MISMATCH,
          entityType: 'Sale',
          pharmacyId,
          details: {
            medicationIds: Array.isArray(payload.items)
              ? payload.items.map((i) => i.medicationId)
              : [],
            expected: err.details && err.details.expected,
            received: err.details && err.details.received,
          },
        });
      } catch (_) { /* best effort */ }

      try {
        const findings = await evaluateInline(['sale_integrity'], {
          pharmacyId,
          actor: { id: actor.id, role: actor.role, label: `user:${actor.id}` },
          event: {
            action: ACTIONS.POS_TOTAL_MISMATCH,
            occurredAt: new Date(),
            payload: {
              medicationCount: Array.isArray(payload.items) ? payload.items.length : 0,
            },
          },
        });
        if (findings.length > 0) {
          await alert.deliver(findings, {
            pharmacyId,
            actor: { id: actor.id, role: actor.role, label: `user:${actor.id}` },
          });
        }
      } catch (_) { /* detection is best-effort */ }
    }
    throw err;
  });

  // P-12 hook #8: off_hours notice on a sale. Notice only — a sale is not
  // blocked off-hours (blocking mid-transaction is worse than an alert); the
  // manager sees it in the feed.
  try {
    const { open } = await isWithinOperatingHours(pharmacyId);
    if (!open) {
      const settings = await settingsService.getSettings(pharmacyId);
      const findings = await evaluateInline(['off_hours'], {
        pharmacyId,
        actor: actor ? { id: actor.id, role: actor.role, label: `user:${actor.id}` } : null,
        settings: {
          offHours: true,
          staffOpeningHoursOnly: Boolean(settings && settings.staffOpeningHoursOnly),
        },
      });
      if (findings.length > 0) {
        await alert.deliver(findings, {
          pharmacyId,
          actor: actor ? { id: actor.id, role: actor.role, label: `user:${actor.id}` } : null,
        });
      }
    }
  } catch (_) { /* detection is best-effort */ }

  return saleResult;
}


// Void a sale. Rules (Doc 2 §6.3):
//   - STAFF / TECHNICIAN: only their own sale, only within PharmacySetting.voidWindowMinutes
//   - PHARMACIST / MANAGER: any sale, any time
//   - reasonCode from a fixed list; note required for OTHER
//   - stock is restored once per line, inside the same transaction
//   - the original row stays, marked VOIDED
const VOID_REASONS = ['MISTAKE', 'CUSTOMER_CANCELLED', 'WRONG_ITEM', 'OTHER'];

async function voidSale({ actor, pharmacyId, saleId, reasonCode, note }) {
  if (!VOID_REASONS.includes(reasonCode)) {
    throw appError('VALIDATION_ERROR', `Invalid void reason: ${reasonCode}`);
  }
  if (reasonCode === 'OTHER' && (!note || !note.trim())) {
    throw appError('VALIDATION_ERROR', 'A note is required when the reason is OTHER.');
  }

  return prisma.$transaction(async (tx) => {
    // Lock the sale row so two void attempts cannot both restore stock.
    const sale = await repo.findSaleById(tx, pharmacyId, saleId);
    if (!sale) throw appError('NOT_FOUND', 'Sale not found.');
    if (sale.status !== 'COMPLETED') {
      throw appError('CONFLICT', `Sale is already ${sale.status}.`);
    }

    const isPrivileged =
      actor.role === 'PHARMACIST' || actor.role === 'MANAGER';
    const isOwnSale = sale.cashierId === actor.id;

    if (!isPrivileged) {
      if (!isOwnSale) {
        throw appError('FORBIDDEN_CAPABILITY', 'You can only void your own sales.');
      }
      const windowMinutes = await repo.getVoidWindowMinutes(tx, pharmacyId);
      const ageMs = Date.now() - new Date(sale.createdAt).getTime();
      if (ageMs > windowMinutes * 60 * 1000) {
        throw appError('FORBIDDEN_CAPABILITY', `Void window (${windowMinutes} min) has passed.`);
      }
    }

    // Restore stock for every line, exactly once.
    for (const item of sale.saleItems) {
      await repo.restockMedication(tx, pharmacyId, item.medicationId, item.quantity);
    }

    const updated = await repo.markSaleVoided(tx, saleId, actor.id, reasonCode);

    await createAuditLog({
      action: ACTIONS.POS_SALE_VOIDED,
      entityType: 'Sale',
      entityId: saleId,
      pharmacyId,
      details: {
        receiptNo: sale.receiptNo,
        reasonCode,
        note: note || null,
        voidedById: actor.id,
        lineCount: sale.saleItems.length,
      },
      tx,
    });

    return updated;
  });
}


// Partial or full refund of a sale. PHARMACIST / MANAGER only (enforced by the
// route's requireCapability). T1 step-up. Optional per-line restock.
//   - refundOfSaleId on the new Sale row links back
//   - amount = sum of line refunds; must be <= refundLimitKobo
//   - above the cap: APPROVAL_REQUIRED (a separate manager confirms)
//   - a full refund flips the original status to REFUNDED
const REFUND_REASONS = ['MISTAKE', 'DAMAGED', 'CUSTOMER_RETURN', 'OTHER'];

async function refundSale({ actor, pharmacyId, saleId, lines, reasonCode, note }) {
  if (!REFUND_REASONS.includes(reasonCode)) {
    throw appError('VALIDATION_ERROR', `Invalid refund reason: ${reasonCode}`);
  }
  if (!Array.isArray(lines) || lines.length === 0) {
    throw appError('VALIDATION_ERROR', 'Refund lines are required.');
  }

  return prisma.$transaction(async (tx) => {
    const sale = await repo.findSaleById(tx, pharmacyId, saleId);
    if (!sale) throw appError('NOT_FOUND', 'Sale not found.');
    if (sale.status === 'VOIDED') {
      throw appError('CONFLICT', 'Cannot refund a voided sale.');
    }
    if (sale.status === 'REFUNDED') {
      throw appError('CONFLICT', 'Sale is already refunded.');
    }

    // Validate each refund line against the original sale
    const itemByMed = new Map(sale.saleItems.map((i) => [i.medicationId, i]));
    let refundTotalKobo = 0;
    const refundLines = [];
    for (const line of lines) {
      const orig = itemByMed.get(line.medicationId);
      if (!orig) throw appError('VALIDATION_ERROR', `Line ${line.medicationId} not in sale`);
      if (line.quantity < 1 || line.quantity > orig.quantity) {
        throw appError('VALIDATION_ERROR', `Invalid refund quantity for ${line.medicationId}`);
      }
      const unit = Number(orig.unitPriceKobo);
      refundTotalKobo += unit * line.quantity;
      refundLines.push({
        medicationId: line.medicationId,
        quantity: line.quantity,
        unitPriceKobo: unit,
        restock: line.restock !== false,
      });
    }

    const { refundLimitKobo } = await repo.getRefundSettings(tx, pharmacyId);
    if (refundTotalKobo > refundLimitKobo) {
      throw appError('APPROVAL_REQUIRED', null, {
        amountKobo: refundTotalKobo,
        limitKobo: refundLimitKobo,
      });
    }

    // Restock (per line, caller's choice)
    for (const line of refundLines) {
      if (line.restock) {
        await repo.restockMedication(tx, pharmacyId, line.medicationId, line.quantity);
      }
    }

    // Is this a full refund (every line fully refunded)?
    const isFull =
      refundLines.length === sale.saleItems.length &&
      refundLines.every((rl) => rl.quantity === itemByMed.get(rl.medicationId).quantity);

    let original = sale;
    if (isFull) {
      original = await repo.markSaleRefunded(tx, saleId);    }

    await createAuditLog({
      action: ACTIONS.POS_SALE_REFUNDED,
      entityType: 'Sale',
      entityId: saleId,
      pharmacyId,
      details: {
        receiptNo: sale.receiptNo,
        amountKobo: refundTotalKobo,
        reasonCode,
        note: note || null,
        refundedById: actor.id,
        full: isFull,
      },
      tx,
    });

    return { original, refundTotalKobo, isFull };
  });
}

// Receipt lookup. Returns the sale without totals unless the caller holds
// sales.view.all — the route passes the capability list via actor.
async function lookupSale({ actor, pharmacyId, receiptNo }) {
  const sale = await prisma.sale.findFirst({
    where: { pharmacyId, receiptNo: Number(receiptNo) },
    include: { saleItems: true },
  });
  if (!sale) throw appError('NOT_FOUND', 'Receipt not found.');
  const canSeeTotals = (actor.capabilities || []).includes('sales.view.all');
  const base = {
    id: sale.id,
    receiptNo: sale.receiptNo,
    status: sale.status,
    paymentMethod: sale.paymentMethod,
    createdAt: sale.createdAt,
    items: sale.saleItems.map((i) => ({
      medicationId: i.medicationId,
      quantity: i.quantity,
      name: i.nameSnapshot,
      ...(canSeeTotals ? { price: Number(i.unitPriceKobo) / 100 } : {}),
    })),
  };
  if (canSeeTotals) {
    base.totalKobo = Number(sale.totalKobo);
    base.total = Number(sale.totalKobo) / 100;
  }
  return base;
}

// Shift open. One open shift per user at a time.
async function openShift({ actor, pharmacyId, openingCashKobo }) {
  const existing = await repo.findOpenShiftForUser(prisma, pharmacyId, actor.id);
  if (existing) throw appError('CONFLICT', 'You already have an open shift.');
  return repo.createShift(prisma, {
    pharmacyId,
    userId: actor.id,
    openingCashKobo: openingCashKobo || 0,
  });
}

/**
 * P-09 follow-up: read the caller's open shift, or null. The route is what
 * lets the mobile show "Shift open since HH:MM" instead of guessing. Shadow
 * mode: a missing shift does not block sales.
 */
async function currentShift({ actor, pharmacyId }) {
  const shift = await repo.findOpenShiftForUser(prisma, pharmacyId, actor.id);
  if (!shift) return { shift: null };
  return {
    shift: {
      id: shift.id,
      openedAt: shift.openedAt,
      openingCashKobo: String(shift.openingCashKobo),
    },
  };
}

// Shift close. Expected cash = cash sales for the shift window.
async function closeShift({ actor, pharmacyId, countedCashKobo }) {
  const shift = await repo.findOpenShiftForUser(prisma, pharmacyId, actor.id);
  if (!shift) throw appError('NOT_FOUND', 'You have no open shift.');
  const expected = await repo.computeExpectedCashForShift(prisma, shift);
  const counted = BigInt(countedCashKobo);
  return repo.closeShift(prisma, shift.id, {
    expectedCashKobo: expected,
    countedCashKobo: counted,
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

// SEC-23: prevent CSV formula injection. Cells beginning with = + - @ TAB
// or CR are prefixed with a single quote so Excel/Sheets treat them as
// literal text. Applied to every cell so future columns are safe by default.
function escapeCsvCell(value) {
  if (value == null) return '';
  const s = String(value);
  if (/^[=+\-@\t\r]/.test(s)) return `'${s}`;
  return s;
}

function csvRow(cells) {
  return cells.map(escapeCsvCell).map((c) => {
    if (/[",\n\r]/.test(c)) return `"${c.replace(/"/g, '""')}"`;
    return c;
  }).join(',');
}

const EXPORT_ROW_CAP = 10000;

// Export sales to CSV. Capped at EXPORT_ROW_CAP rows (truncated with a
// header flag) and watermarked with pharmacy id + generation timestamp.
async function exportSalesCsv(pharmacyId, { date, startDate, endDate, paymentMethod } = {}) {
  const where = { pharmacyId };
  if (date) {
    where.createdAt = { gte: new Date(date + 'T00:00:00.000Z'), lte: new Date(date + 'T23:59:59.999Z') };
  } else if (startDate && endDate) {
    where.createdAt = {
      gte: new Date(startDate + 'T00:00:00.000Z'),
      lte: new Date(endDate + 'T23:59:59.999Z'),
    };
  }
  if (paymentMethod) where.paymentMethod = paymentMethod;

  const sales = await prisma.sale.findMany({
    where,
    orderBy: { createdAt: 'desc' },
    take: EXPORT_ROW_CAP + 1,
  });
  const truncated = sales.length > EXPORT_ROW_CAP;
  const rows = truncated ? sales.slice(0, EXPORT_ROW_CAP) : sales;

  const lines = [];
  lines.push(`# Manzu confidential export - pharmacy ${pharmacyId} - generated ${new Date().toISOString()} - rows ${rows.length}${truncated ? ' (truncated)' : ''}`);
  lines.push(csvRow(['Transaction ID', 'Date', 'Time', 'Items Count', 'Total Amount', 'Payment Method']));
  for (const sale of rows) {
    const d = new Date(sale.createdAt);
    const items = Array.isArray(sale.items) ? sale.items : [];
    const itemsCount = items.reduce((sum, it) => sum + (Number(it.quantity) || 0), 0);
    lines.push(csvRow([sale.id, d.toLocaleDateString(), d.toLocaleTimeString(), itemsCount, sale.total, sale.paymentMethod]));
  }
  return { csv: lines.join('\n'), rowCount: rows.length, truncated, pharmacyId };
}
module.exports = {
  recordSale,
  voidSale,
  refundSale,
  lookupSale,
  openShift,
  currentShift,
  closeShift,
  fetchSales,
  exportSalesCsv,
};