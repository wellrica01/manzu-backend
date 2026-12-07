/**
 * PHARMACY MEDICATIONS REPOSITORY
 * 
 * Database access layer for pharmacy medication inventory operations
 */

const prisma = require('../../../core/database/prisma');
const { buildMedicationWhereClause } = require('../../../utils/medicationAccessControl');

/**
 * Get all medications accessible to a pharmacy (virtual catalog)
 */
async function getApplicableMedications(pharmacyType) {
  const whereClause = buildMedicationWhereClause(pharmacyType);
  
  return await prisma.medication.findMany({
    where: whereClause,
    include: {
      Manufacturer: { select: { id: true, name: true } },
      Medication_MedicationIngredient: {
        include: {
          MedicationIngredient: {
            include: { ActiveSubstance: true },
          },
        },
      },
    },
    orderBy: { brandName: 'asc' },
  });
}

/**
 * Get medication catalog with inventory status
 */
async function getMedicationCatalogWithInventory(pharmacyId, pharmacyType, { skip, limit, where }) {
  // Get applicable medications for this pharmacy type
  const medicationWhere = buildMedicationWhereClause(pharmacyType);
  
  // Merge with additional filters (search, etc.)
  const combinedWhere = {
    ...medicationWhere,
    ...(where?.Medication || {}),
  };
  
  // Get medications
  const medications = await prisma.medication.findMany({
    where: combinedWhere,
    include: {
      Manufacturer: { select: { id: true, name: true } },
      Medication_MedicationIngredient: {
        include: {
          MedicationIngredient: {
            include: { ActiveSubstance: true },
          },
        },
      },
      MedicationAvailability: {
        where: { pharmacyId },
      },
    },
    orderBy: { brandName: 'asc' },
    take: limit,
    skip,
  });
  
  // Count total
  const total = await prisma.medication.count({ where: combinedWhere });
  
  return { medications, total };
}

/**
 * Original findMedications - now returns only stocked items
 */
async function findMedications(pharmacyId, { skip, limit, where }) {
  return await prisma.$transaction([
    prisma.medicationAvailability.findMany({
      where,
      include: {
        Medication: {
          include: {
            Manufacturer: { select: { id: true, name: true } },
            Medication_MedicationIngredient: {
              include: {
                MedicationIngredient: {
                  include: { ActiveSubstance: true },
                },
              },
            },
          },
        },
      },
      orderBy: { Medication: { brandName: 'asc' } },
      take: limit,
      skip,
    }),
    prisma.medicationAvailability.count({ where }),
  ]);
}

async function getInventoryStats(pharmacyId) {
  const allInventoryWhere = { pharmacyId, archivedAt: null };
  const today = new Date();
  const thirtyDaysFromNow = new Date();
  thirtyDaysFromNow.setDate(today.getDate() + 30);

  return await prisma.$transaction([
    prisma.medicationAvailability.count({ where: allInventoryWhere }),
    prisma.medicationAvailability.count({ where: { ...allInventoryWhere, stock: { lt: 10, gt: 0 } } }),
    prisma.medicationAvailability.count({ where: { ...allInventoryWhere, stock: { equals: 0 } } }),
    prisma.medicationAvailability.count({ where: { ...allInventoryWhere, expiryDate: { gte: today, lte: thirtyDaysFromNow } } }),
    prisma.medicationAvailability.findMany({ where: allInventoryWhere, select: { stock: true, price: true } }),
  ]);
}

async function getAllMedications() {
  return await prisma.medication.findMany({
    include: {
      Medication_MedicationIngredient: {
        include: {
          MedicationIngredient: {
            include: { ActiveSubstance: true },
          },
        },
      },
    },
  });
}

async function findMedicationInInventory(medicationId, pharmacyId) {
  return await prisma.medicationAvailability.findUnique({
    where: { medicationId_pharmacyId: { medicationId, pharmacyId } },
    include: {
      Medication: { 
        include: { 
          Manufacturer: true,
          Medication_MedicationIngredient: { 
            include: { 
              MedicationIngredient: { 
                include: { ActiveSubstance: true } 
              } 
            } 
          } 
        } 
      },
    },
  });
}

async function createMedicationInInventory(data) {
  return await prisma.medicationAvailability.create({
    data,
    include: {
      Medication: { 
        include: { 
          Manufacturer: true,
          Medication_MedicationIngredient: { 
            include: { 
              MedicationIngredient: { 
                include: { ActiveSubstance: true } 
              } 
            } 
          } 
        } 
      },
    },
  });
}

async function updateMedicationInInventory(medicationId, pharmacyId, data) {
  return await prisma.medicationAvailability.update({
    where: { medicationId_pharmacyId: { medicationId, pharmacyId } },
    data,
    include: {
      Medication: { 
        include: { 
          Manufacturer: true,
          Medication_MedicationIngredient: { 
            include: { 
              MedicationIngredient: { 
                include: { ActiveSubstance: true } 
              } 
            } 
          } 
        } 
      },
    },
  });
}

async function deleteMedicationFromInventory(medicationId, pharmacyId) {
  return await prisma.medicationAvailability.delete({
    where: { medicationId_pharmacyId: { medicationId, pharmacyId } },
  });
}

/**
 * Upsert medication in inventory (create or update)
 */
async function upsertMedicationInInventory(medicationId, pharmacyId, data) {
  return await prisma.medicationAvailability.upsert({
    where: { 
      medicationId_pharmacyId: { medicationId, pharmacyId } 
    },
    create: {
      medicationId,
      pharmacyId,
      ...data,
    },
    update: data,
    include: {
      Medication: { 
        include: { 
          Manufacturer: true,
          Medication_MedicationIngredient: { 
            include: { 
              MedicationIngredient: { 
                include: { ActiveSubstance: true } 
              } 
            } 
          } 
        } 
      },
    },
  });
}

// ---------------------------------------------------------------------------
// P-10: inventory integrity — transactional helpers
// Every function here takes an optional `tx` (a Prisma transaction client).
// Callers must pass the tx when they're inside a `prisma.$transaction` so the
// adjustment row, the stock update, and the audit event commit or roll back
// together.
// ---------------------------------------------------------------------------

// Read the inventory row inside a tx with FOR UPDATE so the current stock is
// authoritative. Returns null when the row doesn't exist (a first-time receive
// creates it, a downward adjust does not).
async function findInventoryRowForUpdate(tx, pharmacyId, medicationId) {
  const rows = await tx.$queryRaw`
    SELECT "medicationId", "pharmacyId", stock, price, "expiryDate", "batchNumber",
           "archivedAt", "archivedById"
    FROM "MedicationAvailability"
    WHERE "pharmacyId" = ${pharmacyId}::int
      AND "medicationId" = ${medicationId}::int
    FOR UPDATE
  `;
  return rows[0] || null;
}

// Write the StockAdjustment row. Caller provides before/after/delta computed
// under the row lock; this is a straight insert.
async function insertStockAdjustment(tx, data) {
  return tx.stockAdjustment.create({
    data: {
      pharmacyId: data.pharmacyId,
      medicationId: data.medicationId,
      userId: data.userId,
      before: data.before,
      after: data.after,
      delta: data.delta,
      reasonCode: data.reasonCode,
      note: data.note || null,
      status: data.status || 'APPLIED',
      approvedById: data.approvedById || null,
    },
  });
}

// Unconditional stock set. The delta and approval logic have already been
// validated under the lock in findInventoryRowForUpdate.
async function setStock(tx, pharmacyId, medicationId, newStock) {
  return tx.medicationAvailability.update({
    where: { medicationId_pharmacyId: { medicationId, pharmacyId } },
    data: { stock: newStock },
  });
}

// Append a PriceHistory row (oldPrice + newPrice + actor). The existing
// PriceHistory table already has price + recordedAt; P-10 adds oldPrice and
// changedById, so the row is fully attributed.
async function insertPriceHistory(tx, data) {
  return tx.priceHistory.create({
    data: {
      pharmacyId: data.pharmacyId,
      medicationId: data.medicationId,
      price: data.newPrice,
      oldPrice: data.oldPrice,
      changedById: data.changedById,
    },
  });
}

// Set archivedAt + archivedById. The row stays; queries filter it out.
async function setArchived(tx, pharmacyId, medicationId, archivedById) {
  return tx.medicationAvailability.update({
    where: { medicationId_pharmacyId: { medicationId, pharmacyId } },
    data: { archivedAt: new Date(), archivedById },
  });
}

// Find a PENDING_APPROVAL adjustment for the manager's confirm route. Scoped
// to the pharmacy so a manager can't approve another pharmacy's adjustment.
async function findPendingAdjustment(tx, pharmacyId, adjustmentId) {
  return tx.stockAdjustment.findFirst({
    where: {
      id: adjustmentId,
      pharmacyId,
      status: 'PENDING_APPROVAL',
    },
  });
}

// Mark an adjustment APPROVED and apply the stock change. Called by
// approveAdjustment() after findPendingAdjustment returns the row and the
// manager has been verified.
async function applyApprovedAdjustment(tx, adjustment, approvedById) {
  // Move stock to the `after` value computed at request time. The `after` is
  // authoritative because the lock is re-taken by the caller (findInventoryRowForUpdate)
  // before this runs.
  await tx.medicationAvailability.update({
    where: {
      medicationId_pharmacyId: {
        medicationId: adjustment.medicationId,
        pharmacyId: adjustment.pharmacyId,
      },
    },
    data: { stock: adjustment.after },
  });
  return tx.stockAdjustment.update({
    where: { id: adjustment.id },
    data: { status: 'APPLIED', approvedById },
  });
}

module.exports = {
  findMedications,
  getInventoryStats,
  getAllMedications,
  getApplicableMedications,
  getMedicationCatalogWithInventory,
  findMedicationInInventory,
  createMedicationInInventory,
  updateMedicationInInventory,
  upsertMedicationInInventory,
  deleteMedicationFromInventory,
  findInventoryRowForUpdate,
  insertStockAdjustment,
  setStock,
  insertPriceHistory,
  setArchived,
  findPendingAdjustment,
  applyApprovedAdjustment,
};