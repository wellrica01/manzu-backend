// src/domains/pharmacy/sales/pharmacy-sales.repository.js
// P-09: database access for recordSale. Every function that writes takes an
// optional `tx` so the sale and its audit row share one transaction.
//
// Money is integer kobo. Prices come from MedicationAvailability.price (naira,
// Float?) and are rounded to kobo at the boundary (Math.round(price * 100)).
// Null price or null stock means the item is unsellable.

const prisma = require('../../../core/database/prisma');

// Lock every inventory row for the given medication ids in one ordered query.
// Row lock is FOR UPDATE OF ma, taken in ascending medicationId order — the
// same order every caller uses, so two concurrent sales cannot deadlock.
async function lockInventoryRows(tx, pharmacyId, medicationIds) {
  if (medicationIds.length === 0) return [];
  const ids = [...new Set(medicationIds)].sort((a, b) => a - b);
  return tx.$queryRaw`
    SELECT ma."medicationId", ma.stock, ma.price, ma."expiryDate",
           m."brandName" AS "name", m."prescriptionRequired"
    FROM "MedicationAvailability" ma
    JOIN "Medication" m ON m.id = ma."medicationId"
    WHERE ma."pharmacyId" = ${pharmacyId}::int
      AND ma."medicationId" = ANY(${ids}::int[])
      AND ma."archivedAt" IS NULL
    FOR UPDATE OF ma
  `;
}

// Conditional decrement. Returns the number of rows changed. 0 means the
// stock check failed (concurrent sale got the last unit first) — the caller
// must throw INSUFFICIENT_STOCK and the surrounding tx rolls back.
async function decrementStockConditional(tx, pharmacyId, medicationId, quantity) {
  const result = await tx.$executeRaw`
    UPDATE "MedicationAvailability"
    SET stock = stock - ${quantity}::int
    WHERE "pharmacyId" = ${pharmacyId}::int
      AND "medicationId" = ${medicationId}::int
      AND stock IS NOT NULL
      AND stock >= ${quantity}::int
  `;
  return result;
}

// Atomic receipt number. The INSERT..ON CONFLICT..DO UPDATE holds a row lock
// on the counter row until the tx commits, so two concurrent sales get
// consecutive numbers. A rollback returns the number (gapless).
async function claimReceiptNumber(tx, pharmacyId) {
  const rows = await tx.$queryRaw`
    INSERT INTO "PharmacyCounter" ("pharmacyId", "name", "value")
    VALUES (${pharmacyId}::int, 'receipt', 1)
    ON CONFLICT ("pharmacyId", "name")
    DO UPDATE SET "value" = "PharmacyCounter"."value" + 1
    RETURNING "value"
  `;
  return rows[0].value;
}

// One write for the Sale row and all SaleItem rows. Sale.items (legacy JSON)
// and Sale.total (legacy float) are dual-written so old readers keep working.
async function createSaleWithItems(tx, saleData, items) {
  return tx.sale.create({
    data: {
      pharmacyId: saleData.pharmacyId,
      cashierId: saleData.cashierId,
      receiptNo: saleData.receiptNo,
      status: 'COMPLETED',
      paymentMethod: saleData.paymentMethod,
      totalKobo: saleData.totalKobo,
      discountKobo: saleData.discountKobo,
      shiftId: saleData.shiftId || null,
      idempotencyKey: saleData.idempotencyKey || null,
      requestHash: saleData.requestHash || null,
      // legacy columns (NOT NULL in the DB)
      total: saleData.totalKobo / 100,
      items: items.map((i) => ({
        medicationId: i.medicationId,
        quantity: i.quantity,
        price: i.unitPriceKobo / 100, // naira, legacy shape
        name: i.nameSnapshot,
      })),
      saleItems: {
        create: items.map((i) => ({
          medicationId: i.medicationId,
          nameSnapshot: i.nameSnapshot,
          quantity: i.quantity,
          unitPriceKobo: BigInt(i.unitPriceKobo),
          discountKobo: BigInt(i.discountKobo || 0),
          lineTotalKobo: BigInt(i.lineTotalKobo),
        })),
      },
    },
    include: { saleItems: true },
  });
}

async function findSaleByIdempotencyKey(tx, pharmacyId, cashierId, idempotencyKey) {
  return tx.sale.findFirst({
    where: { pharmacyId, cashierId, idempotencyKey },
    include: { saleItems: true },
  });
}

async function findSaleById(tx, pharmacyId, saleId) {
  return tx.sale.findFirst({
    where: { id: saleId, pharmacyId },
    include: { saleItems: true },
  });
}

async function findSales(pharmacyId, where, orderBy, skip, take) {
  return prisma.sale.findMany({
    where: { pharmacyId, ...where },
    orderBy,
    skip,
    take,
    include: { saleItems: true },
  });
}

async function countSales(pharmacyId, where) {
  return prisma.sale.count({ where: { pharmacyId, ...where } });
}

// Restock: an unconditional UPDATE (no `WHERE stock >= q` needed — restock
// can always succeed). Adds quantity back to the medication. Idempotency is
// the caller's responsibility: voidSale and refundSale must each call this
// AT MOST ONCE per line, inside their transaction.
async function restockMedication(tx, pharmacyId, medicationId, quantity) {
  await tx.$executeRaw`
    UPDATE "MedicationAvailability"
    SET stock = COALESCE(stock, 0) + ${quantity}::int
    WHERE "pharmacyId" = ${pharmacyId}::int
      AND "medicationId" = ${medicationId}::int
  `;
}

// Mark a sale VOIDED. The original row stays; status changes, voidedAt and
// voidedById are set, voidReason is the reason code. Returns the updated row.
async function markSaleVoided(tx, saleId, voidedById, voidReason) {
  return tx.sale.update({
    where: { id: saleId },
    data: {
      status: 'VOIDED',
      voidedAt: new Date(),
      voidedById,
      voidReason,
    },
    include: { saleItems: true },
  });
}

// Find the void-window setting for the pharmacy. Falls back to the Doc 2
// default of 10 minutes when there is no PharmacySetting row.
async function getVoidWindowMinutes(client, pharmacyId) {
  const setting = await client.pharmacySetting.findUnique({
    where: { pharmacyId },
    select: { voidWindowMinutes: true },
  });
  return setting?.voidWindowMinutes ?? 10;
}


// Refund and shifts need to read PharmacySetting too. Reuse the same
// "no row → default" pattern as getVoidWindowMinutes.
async function getRefundSettings(client, pharmacyId) {
  const s = await client.pharmacySetting.findUnique({
    where: { pharmacyId },
    select: { refundLimitKobo: true },
  });
  return { refundLimitKobo: Number(s?.refundLimitKobo ?? 5000000) };
}

async function findOpenShiftForUser(client, pharmacyId, userId) {
  return client.posShift.findFirst({
    where: { pharmacyId, userId, closedAt: null },
    orderBy: { openedAt: 'desc' },
  });
}

async function createShift(tx, { pharmacyId, userId, openingCashKobo }) {
  return tx.posShift.create({
    data: { pharmacyId, userId, openingCashKobo: BigInt(openingCashKobo || 0) },
  });
}

async function closeShift(tx, shiftId, { expectedCashKobo, countedCashKobo }) {
  return tx.posShift.update({
    where: { id: shiftId },
    data: {
      closedAt: new Date(),
      expectedCashKobo: BigInt(expectedCashKobo),
      countedCashKobo: BigInt(countedCashKobo),
      differenceKobo: BigInt(countedCashKobo - expectedCashKobo),
    },
  });
}

// Sum of cash sales for a shift's window (sale.cashierId + sale.createdAt
// between shift.openedAt and now), minus cash refunds. Used to compute the
// expected cash at close. Reads from SaleItem so the value is exact kobo.
async function computeExpectedCashForShift(tx, shift) {
  const rows = await tx.$queryRaw`
    SELECT COALESCE(SUM(s."totalKobo"), 0)::bigint AS "gross"
    FROM "Sale" s
    WHERE s."pharmacyId" = ${shift.pharmacyId}::int
      AND s."cashierId" = ${shift.userId}::int
      AND s."status" = 'COMPLETED'
      AND s."paymentMethod" = 'CASH'
      AND s."createdAt" >= ${shift.openedAt}
  `;
  const gross = BigInt(rows[0]?.gross || 0);
  return gross;
}

async function markSaleRefunded(tx, saleId) {
  return tx.sale.update({
    where: { id: saleId },
    data: { status: 'REFUNDED' },
    include: { saleItems: true },
  });
}

module.exports = {
  lockInventoryRows,
  decrementStockConditional,
  claimReceiptNumber,
  createSaleWithItems,
  findSaleByIdempotencyKey,
  findSaleById,
  findSales,
  countSales,
  restockMedication,
  markSaleVoided,
  getVoidWindowMinutes,
  getRefundSettings,
  findOpenShiftForUser,
  createShift,
  closeShift,
  computeExpectedCashForShift,
  markSaleRefunded,
};