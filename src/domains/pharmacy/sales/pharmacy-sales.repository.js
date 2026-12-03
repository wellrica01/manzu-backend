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
           m."name", m."prescriptionRequired"
    FROM "MedicationAvailability" ma
    JOIN "Medication" m ON m.id = ma."medicationId"
    WHERE ma."pharmacyId" = ${pharmacyId}::int
      AND ma."medicationId" = ANY(${ids}::int[])
    ORDER BY ma."medicationId"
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

module.exports = {
  lockInventoryRows,
  decrementStockConditional,
  claimReceiptNumber,
  createSaleWithItems,
  findSaleByIdempotencyKey,
  findSaleById,
  findSales,
  countSales,
};