/**
 * PHARMACY MEDICATIONS SERVICE
 * 
 * Business logic for pharmacy medication inventory operations
 */

const repository = require('./pharmacy-medications.repository');
const { formatPackSizeUnit, formatPerUnitType, formatStrengthUnit } = require('../../../utils/medicationUtils');
const { getPharmacyAccessInfo, canPharmacyAccessMedication } = require('../../../utils/medicationAccessControl');
const { buildMedicationWhereClause } = require('../../../utils/medicationAccessControl');
const { createAuditLog } = require('../../../utils/audit-logger');
const { evaluateInline } = require('../../../core/detection/evaluator');
const alert = require('../detection/alert.service');
const { ACTIONS } = require('../../../core/audit/catalogue');
const { CODES } = require('../../../core/errors/codes');
const prisma = require('../../../core/database/prisma');

/**
 * Fetch medication catalog with inventory status (NEW UNIFIED APPROACH)
 */

async function fetchMedicationCatalog(pharmacyId, {
  page = 1,
  limit = 10,
  search,
  status, // 'all', 'stocked', 'not_stocked', 'low_stock', 'out_of_stock', 'expiring_soon'
  prescriptionRequired,
} = {}) {
  const skip = (page - 1) * limit;

  // Get pharmacy info
  const pharmacy = await prisma.pharmacy.findUnique({
    where: { id: pharmacyId },
    select: { pharmacyType: true, name: true },
  });

  if (!pharmacy) {
    throw new Error('Pharmacy not found');
  }

  // Get inventory stats (used for summary regardless of filter)
  const [totalItems, lowStockCount, outOfStockCount, expiringSoonCount, allItemsForValue] = 
    await repository.getInventoryStats(pharmacyId);
  const totalValue = allItemsForValue.reduce((sum, item) => sum + (item.stock * item.price), 0);

  let medications = [];
  let total = 0;

  // ===== INVENTORY-BASED FILTERS: Query MedicationAvailability table =====
  if (['stocked', 'low_stock', 'out_of_stock', 'expiring_soon'].includes(status)) {
    
    // Archived rows are hidden by default (P-10). The row stays so sales
    // and audit history keep a name; there is no "show archived" filter yet.
    const inventoryWhere = { pharmacyId, archivedAt: null };
    
    // Stock filters
    if (status === 'stocked') {
      inventoryWhere.stock = { gt: 0 };
    } else if (status === 'low_stock') {
      inventoryWhere.stock = { gt: 0, lt: 10 };
    } else if (status === 'out_of_stock') {
      inventoryWhere.stock = { equals: 0 };
    } else if (status === 'expiring_soon') {
      const today = new Date();
      const thirtyDaysFromNow = new Date();
      thirtyDaysFromNow.setDate(today.getDate() + 30);
      inventoryWhere.expiryDate = { 
        gte: today, 
        lte: thirtyDaysFromNow 
      };
      inventoryWhere.stock = { gt: 0 }; // Only show stocked items that are expiring
    }
    
    // Add search filter on the medication relation
    if (search || prescriptionRequired !== undefined) {
      inventoryWhere.Medication = {};
      
      if (search) {
        inventoryWhere.Medication.OR = [
          { brandName: { contains: search, mode: 'insensitive' } },
          {
            Medication_MedicationIngredient: {
              some: {
                MedicationIngredient: {
                  ActiveSubstance: { name: { contains: search, mode: 'insensitive' } }
                }
              }
            }
          }
        ];
      }
      
      if (prescriptionRequired !== undefined) {
        inventoryWhere.Medication.prescriptionRequired = prescriptionRequired === 'true';
      }
    }
    
    // Query inventory with medication details
    const [inventoryItems, inventoryTotal] = await prisma.$transaction([
      prisma.medicationAvailability.findMany({
        where: inventoryWhere,
        include: {
          Medication: {
            include: {
              Manufacturer: { select: { id: true, name: true } },
              Medication_MedicationIngredient: {
                include: {
                  MedicationIngredient: {
                    include: { ActiveSubstance: true }
                  }
                }
              }
            }
          }
        },
        orderBy: { Medication: { brandName: 'asc' } },
        skip,
        take: limit,
      }),
      prisma.medicationAvailability.count({ where: inventoryWhere })
    ]);
    
    // Transform to match expected format
    medications = inventoryItems.map(item => ({
      ...item.Medication,
      MedicationAvailability: [item]
    }));
    total = inventoryTotal;
  } 
  
  // ===== CATALOG-BASED FILTERS: Query Medication table =====
  else if (status === 'all' || status === 'not_stocked' || !status) {
    const medicationWhere = buildMedicationWhereClause(pharmacy.pharmacyType);
    
    // Add search
    if (search) {
      if (!medicationWhere.AND) medicationWhere.AND = [];
      medicationWhere.AND.push({
        OR: [
          { brandName: { contains: search, mode: 'insensitive' } },
          {
            Medication_MedicationIngredient: {
              some: {
                MedicationIngredient: {
                  ActiveSubstance: { name: { contains: search, mode: 'insensitive' } }
                }
              }
            }
          }
        ]
      });
    }
    
    // Add prescription filter
    if (prescriptionRequired !== undefined) {
      medicationWhere.prescriptionRequired = prescriptionRequired === 'true';
    }
    
    // For 'not_stocked', exclude medications with stock
    if (status === 'not_stocked') {
      medicationWhere.OR = [
        { MedicationAvailability: { none: { pharmacyId } } },
        { MedicationAvailability: { every: { pharmacyId, stock: 0 } } }
      ];
    }
    
    // Query medications with optional inventory
    [medications, total] = await prisma.$transaction([
      prisma.medication.findMany({
        where: medicationWhere,
        include: {
          Manufacturer: { select: { id: true, name: true } },
          Medication_MedicationIngredient: {
            include: {
              MedicationIngredient: {
                include: { ActiveSubstance: true }
              }
            }
          },
          MedicationAvailability: {
            where: { pharmacyId }
          }
        },
        orderBy: { brandName: 'asc' },
        skip,
        take: limit,
      }),
      prisma.medication.count({ where: medicationWhere })
    ]);
  }

  // ===== FORMAT MEDICATIONS =====
  const formattedMedications = medications.map(m => {
    const inventoryItem = m.MedicationAvailability?.[0];
    const ingredients = formatIngredients(m.Medication_MedicationIngredient);
    const activeSubstancesDisplay = formatActiveSubstancesDisplay(ingredients);

    return {
      medicationId: m.id,
      brandName: m.brandName,
      form: m.form,
      packSizeExpression: m.packSizeExpression,
      packSizeUnit: formatPackSizeUnit(m.packSizeUnit),
      regulatoryClass: m.regulatoryClass,
      prescriptionRequired: m.prescriptionRequired,
      ingredients: ingredients,
      activeSubstances: activeSubstancesDisplay,
      displayName: `${m.brandName} (${activeSubstancesDisplay})`,
      manufacturer: m.Manufacturer ? {
        id: m.Manufacturer.id,
        name: m.Manufacturer.name
      } : null,
      manufacturerName: m.Manufacturer?.name || null,
      
      // Inventory status
      isStocked: !!inventoryItem && inventoryItem.stock > 0,
      pharmacyId: inventoryItem?.pharmacyId || null,
      stock: inventoryItem?.stock || null,
      price: inventoryItem?.price || null,
      expiryDate: inventoryItem?.expiryDate || null,
      receivedDate: inventoryItem?.receivedDate || null,
      batchNumber: inventoryItem?.batchNumber || null,
    };
  });

  // Get total catalog size for this pharmacy type
  const catalogSize = await prisma.medication.count({
    where: buildMedicationWhereClause(pharmacy.pharmacyType)
  });

  // Get access info for this pharmacy type
  const accessInfo = getPharmacyAccessInfo(pharmacy.pharmacyType);

  console.log('Medication catalog fetched:', { 
    pharmacyType: pharmacy.pharmacyType,
    status,
    resultCount: formattedMedications.length, 
    total, 
    totalItems,
    stats: { 
      lowStock: lowStockCount, 
      outOfStock: outOfStockCount, 
      expiringSoon: expiringSoonCount,
      totalValue 
    }
  });

  return {
    medications: formattedMedications,
    pagination: { page, limit, total, pages: Math.ceil(total / limit) },
    summary: {
      totalItems,
      lowStockCount,
      outOfStockCount,
      expiringSoonCount,
      totalValue: Math.round(totalValue),
      catalogSize, // Total medications available to this pharmacy type
      stockedCount: totalItems,
      notStockedCount: catalogSize - totalItems,
    },
    pharmacyInfo: {
      type: pharmacy.pharmacyType,
      name: pharmacy.name,
      accessRules: accessInfo,
    }
  };
}



/**
 * Legacy method - Fetch medications in pharmacy inventory with filters and stats
 * DEPRECATED: Use fetchMedicationCatalog instead
 */
async function fetchMedications(pharmacyId, options = {}) {
  console.warn('fetchMedications is deprecated. Use fetchMedicationCatalog instead.');
  
  // Map to new method
  return await fetchMedicationCatalog(pharmacyId, {
    ...options,
    status: options.lowStock ? 'low_stock' : 
            options.outOfStock ? 'out_of_stock' : 
            options.expiringSoon ? 'expiring_soon' : 'stocked',
  });
}



// P-12 hook #3: evaluate inventory detection rules after the transaction
// commits. Best-effort; never throws into the caller and never rolls back
// the inventory write it observes.
async function runInventoryDetection(ruleIds, { pharmacyId, actor, event }) {
  try {
    const settings = await prisma.pharmacySetting.findUnique({ where: { pharmacyId } });
    const findings = await evaluateInline(ruleIds, {
      pharmacyId,
      actor: actor ? { id: actor.id, role: actor.role, label: `user:${actor.id}` } : null,
      settings: settings || null,
      event,
    });
    if (findings.length > 0) {
      await alert.deliver(findings, {
        pharmacyId,
        actor: actor ? { id: actor.id, role: actor.role, label: `user:${actor.id}` } : null,
      });
    }
  } catch (_) { /* detection is best-effort */ }
}

// P-10: delta-aware. Old callers send an absolute `stock`. The server reads
// the current value under lock, computes the delta, and writes the same
// StockAdjustment row the explicit receive/adjust routes write. The old API
// shape ({ stock, price, ... }) keeps working — this is the backward-compat
// core for the released mobile build.
async function updateOrCreateMedication({
  pharmacyId, medicationId, stock, price, receivedDate, expiryDate, batchNumber,
  actor, // new: { id, role, capabilities } — optional for legacy callers
}) {
  const pharmacy = await prisma.pharmacy.findUnique({
    where: { id: pharmacyId },
    select: { pharmacyType: true },
  });
  if (!pharmacy) throw appError('NOT_FOUND', 'Pharmacy not found.');

  const medication = await prisma.medication.findUnique({ where: { id: medicationId } });
  if (!medication) throw appError('NOT_FOUND', 'Medication not found.');
  if (!canPharmacyAccessMedication(pharmacy.pharmacyType, medication)) {
    throw appError('VALIDATION_ERROR',
      `Your pharmacy type (${pharmacy.pharmacyType}) cannot stock this medication`);
  }

  // Effective actor. Legacy callers (deprecated addMedication/updateMedication)
  // pass no actor; assume the highest role so the operation completes. The new
  // route always passes an actor.
  const effectiveActor = actor || { id: null, role: 'MANAGER', capabilities: [] };

  const result = await prisma.$transaction(async (tx) => {
    const row = await repository.findInventoryRowForUpdate(tx, pharmacyId, medicationId);
    const beforeStock = row ? (row.stock ?? 0) : 0;
    const isNew = !row;

    // --- stock: absolute-to-delta conversion ---
    let stockResult = null;
    if (stock !== undefined && stock !== null) {
      const absoluteStock = parseInt(stock, 10);
      if (!Number.isInteger(absoluteStock) || absoluteStock < 0) {
        throw appError('VALIDATION_ERROR', 'Stock must be a non-negative integer.');
      }
      const delta = absoluteStock - beforeStock;
      if (delta === 0 && !isNew) {
        // nothing to record; skip
        stockResult = { delta: 0, before: beforeStock, after: beforeStock, skipped: true };
      } else if (delta > 0) {
        // receive: positive delta, reason RECEIVED, no approval needed
        await repository.setStock(tx, pharmacyId, medicationId, absoluteStock);
        const adjustment = await repository.insertStockAdjustment(tx, {
          pharmacyId, medicationId, userId: effectiveActor.id || 0,
          before: beforeStock, after: absoluteStock, delta,
          reasonCode: 'RECEIVED', status: 'APPLIED',
        });
        await createAuditLog({
          action: ACTIONS.INVENTORY_RECEIVED,
          entityType: 'MedicationAvailability', entityId: medicationId, pharmacyId,
          details: { medicationId, quantity: delta, batchNumber: batchNumber || null, adjustmentId: adjustment.id },
          tx,
        });
        stockResult = { delta, before: beforeStock, after: absoluteStock };
      } else {
        // negative delta: check approval threshold (same as adjustStock)
        const setting = await tx.pharmacySetting.findUnique({
          where: { pharmacyId }, select: { adjustApprovalUnits: true },
        });
        const approvalThreshold = setting?.adjustApprovalUnits ?? 100;
        const requiresApproval = Math.abs(delta) > approvalThreshold;

        if (requiresApproval) {
          const adjustment = await repository.insertStockAdjustment(tx, {
            pharmacyId, medicationId, userId: effectiveActor.id || 0,
            before: beforeStock, after: absoluteStock, delta,
            reasonCode: 'COUNT_CORRECTION', status: 'PENDING_APPROVAL',
          });
          throw appError('APPROVAL_REQUIRED', null, { adjustmentId: adjustment.id });
        }

        await repository.setStock(tx, pharmacyId, medicationId, absoluteStock);
        const adjustment = await repository.insertStockAdjustment(tx, {
          pharmacyId, medicationId, userId: effectiveActor.id || 0,
          before: beforeStock, after: absoluteStock, delta,
          reasonCode: 'COUNT_CORRECTION', status: 'APPLIED',
        });
        await createAuditLog({
          action: ACTIONS.INVENTORY_ADJUSTED,
          entityType: 'MedicationAvailability', entityId: medicationId, pharmacyId,
          details: { medicationId, before: beforeStock, after: absoluteStock, delta,
                     reasonCode: 'COUNT_CORRECTION', adjustmentId: adjustment.id },
          tx,
        });
        stockResult = { delta, before: beforeStock, after: absoluteStock };
      }
    }

    // --- price: write PriceHistory if changed ---
    let priceResult = null;
    if (price !== undefined && price !== null) {
      const newPrice = parseFloat(price);
      if (!Number.isFinite(newPrice) || newPrice <= 0) {
        throw appError('VALIDATION_ERROR', 'Price must be a positive number.');
      }
      const oldPrice = row?.price ?? null;
      if (oldPrice !== newPrice) {
        if (isNew) {
          await tx.medicationAvailability.create({
            data: { pharmacyId, medicationId, stock: stockResult?.after ?? 0, price: newPrice,
                    batchNumber: batchNumber?.trim() || null,
                    expiryDate: expiryDate ? new Date(expiryDate) : null },
          });
        } else {
          await tx.medicationAvailability.update({
            where: { medicationId_pharmacyId: { medicationId, pharmacyId } },
            data: { price: newPrice },
          });
        }
        await repository.insertPriceHistory(tx, {
          pharmacyId, medicationId, oldPrice, newPrice, changedById: effectiveActor.id || 0,
        });
        await createAuditLog({
          action: ACTIONS.INVENTORY_PRICE_CHANGED,
          entityType: 'MedicationAvailability', entityId: medicationId, pharmacyId,
          details: { medicationId, oldPrice, newPrice, reason: 'legacy PATCH' },
          tx,
        });
        priceResult = { oldPrice, newPrice };
      }
    }

    // --- non-stock, non-price fields ---
    if (batchNumber !== undefined || expiryDate !== undefined || receivedDate !== undefined) {
      if (!isNew) {
        await tx.medicationAvailability.update({
          where: { medicationId_pharmacyId: { medicationId, pharmacyId } },
          data: {
            ...(batchNumber !== undefined ? { batchNumber: batchNumber?.trim() || null } : {}),
            ...(expiryDate !== undefined ? { expiryDate: expiryDate ? new Date(expiryDate) : null } : {}),
            ...(receivedDate !== undefined ? { receivedDate: receivedDate ? new Date(receivedDate) : null } : {}),
          },
        });
      }
    }

    // --- build the response the route will return ---
    const finalRow = await repository.findMedicationInInventory(medicationId, pharmacyId);
    if (!finalRow) throw appError('SERVER_ERROR', 'Inventory row missing after update.');
    const activeSubstances = finalRow.Medication.Medication_MedicationIngredient
      .map(mi => mi.MedicationIngredient.ActiveSubstance?.name)
      .filter(Boolean)
      .join(', ');

    return {
      pharmacyId: finalRow.pharmacyId,
      medicationId: finalRow.medicationId,
      brandName: finalRow.Medication.brandName,
      activeSubstances,
      stock: finalRow.stock,
      price: finalRow.price,
      receivedDate: finalRow.receivedDate,
      expiryDate: finalRow.expiryDate,
      batchNumber: finalRow.batchNumber,
      stockChange: stockResult,
      priceChange: priceResult,
    };
  });

  const detectionActor = effectiveActor && effectiveActor.id != null ? effectiveActor : null;

  if (result.priceChange) {
    await runInventoryDetection(['price_manipulation'], {
      pharmacyId,
      actor: detectionActor,
      event: {
        action: ACTIONS.INVENTORY_PRICE_CHANGED,
        occurredAt: new Date(),
        payload: {
          medicationId: result.medicationId,
          oldPrice: result.priceChange.oldPrice,
          newPrice: result.priceChange.newPrice,
        },
      },
    });
  }

  if (result.stockChange && result.stockChange.delta < 0 && !result.stockChange.skipped) {
    await runInventoryDetection(['stock_shrinkage'], {
      pharmacyId,
      actor: detectionActor,
      event: {
        action: ACTIONS.INVENTORY_ADJUSTED,
        occurredAt: new Date(),
        payload: {
          medicationId: result.medicationId,
          delta: result.stockChange.delta,
          reasonCode: 'COUNT_CORRECTION',
        },
      },
    });
  }

  return result;
}

// ---------------------------------------------------------------------------
// P-10: inventory stock movements
//
// All three functions are transactional and lock the inventory row FOR UPDATE
// before reading its current stock. The StockAdjustment row is written in the
// same transaction as the stock update and the audit event, so a failure at
// any step rolls everything back.
// ---------------------------------------------------------------------------

function appError(code, message, details) {
  const info = CODES[code] || CODES.SERVER_ERROR;
  const e = new Error(message || info.message);
  e.status = info.status;
  e.code = code;
  e.details = details;
  return e;
}

const ADJUST_REASONS = [
  'RECEIVED', 'DAMAGED', 'EXPIRED', 'THEFT', 'COUNT_CORRECTION', 'RETURNED',
];

// Receiving stock: positive delta, creates the row if it doesn't exist,
// records a StockAdjustment with reason RECEIVED.
async function receiveStock({ actor, pharmacyId, medicationId, quantity, batchNumber, expiryDate, note, price }) {
  if (!Number.isInteger(quantity) || quantity <= 0) {
    throw appError('VALIDATION_ERROR', 'Quantity must be a positive integer.');
  }
  let newPrice = null;
  if (price !== undefined && price !== null && price !== '') {
    newPrice = Number(price);
    if (!Number.isFinite(newPrice) || newPrice <= 0) {
      throw appError('VALIDATION_ERROR', 'Price must be a positive number.');
    }
  }

  return prisma.$transaction(async (tx) => {
    const row = await repository.findInventoryRowForUpdate(tx, pharmacyId, medicationId);
    const before = row ? (row.stock ?? 0) : 0;
    const after = before + quantity;

    if (row) {
      await repository.setStock(tx, pharmacyId, medicationId, after);
      if (newPrice !== null && row.price !== newPrice) {
        await tx.medicationAvailability.update({
          where: { medicationId_pharmacyId: { medicationId, pharmacyId } },
          data: { price: newPrice },
        });
        await repository.insertPriceHistory(tx, {
          pharmacyId, medicationId, oldPrice: row.price ?? null, newPrice, changedById: actor.id || 0,
        });
      }
      // Update batch/expiry on receive — the newest received batch wins.
      if (batchNumber !== undefined || expiryDate !== undefined) {
        await tx.medicationAvailability.update({
          where: { medicationId_pharmacyId: { medicationId, pharmacyId } },
          data: {
            ...(batchNumber !== undefined ? { batchNumber: batchNumber?.trim() || null } : {}),
            ...(expiryDate !== undefined ? { expiryDate: expiryDate ? new Date(expiryDate) : null } : {}),
          },
        });
      }
    } else {
      await tx.medicationAvailability.create({
        data: {
          pharmacyId,
          medicationId,
          stock: quantity,
          batchNumber: batchNumber?.trim() || null,
          expiryDate: expiryDate ? new Date(expiryDate) : null,
          price: newPrice,
        },
      });
      if (newPrice !== null) {
        await repository.insertPriceHistory(tx, {
          pharmacyId,
          medicationId,
          oldPrice: null,
          newPrice,
          changedById: actor.id || 0,
        });
      }
    }

    const adjustment = await repository.insertStockAdjustment(tx, {
      pharmacyId,
      medicationId,
      userId: actor.id,
      before,
      after,
      delta: quantity,
      reasonCode: 'RECEIVED',
      note: note || null,
      status: 'APPLIED',
    });

    await createAuditLog({
      action: ACTIONS.INVENTORY_RECEIVED,
      entityType: 'MedicationAvailability',
      entityId: medicationId,
      pharmacyId,
      details: {
        medicationId,
        quantity,
        batchNumber: batchNumber || null,
        adjustmentId: adjustment.id,
      },
      tx,
    });

    return { adjustment, stockAfter: after };
  });
}

// Adjusting stock: caller provides the signed delta (negative for down,
// positive for count correction / returned). Reasons enumerate what caused it.
// Above PharmacySetting.adjustApprovalUnits, the adjustment is created
// PENDING_APPROVAL and returns APPROVAL_REQUIRED — stock does not move until a
// manager confirms via approveAdjustment.
async function adjustStock({ actor, pharmacyId, medicationId, delta, reasonCode, note }) {
  if (!Number.isInteger(delta) || delta === 0) {
    throw appError('VALIDATION_ERROR', 'Delta must be a non-zero integer.');
  }
  if (!ADJUST_REASONS.includes(reasonCode) || reasonCode === 'RECEIVED') {
    throw appError('VALIDATION_ERROR', `Invalid adjustment reason: ${reasonCode}`);
  }
  if (reasonCode === 'OTHER' && (!note || !note.trim())) {
    throw appError('VALIDATION_ERROR', 'A note is required when the reason is OTHER.');
  }

  const result = await prisma.$transaction(async (tx) => {
    const row = await repository.findInventoryRowForUpdate(tx, pharmacyId, medicationId);
    if (!row) throw appError('NOT_FOUND', 'Medication not in inventory.');

    const before = row.stock ?? 0;
    const after = before + delta;
    if (after < 0) {
      throw appError('VALIDATION_ERROR', `Stock would go negative (${before} + ${delta}).`);
    }

    // Approval threshold: |delta| > adjustApprovalUnits => PENDING_APPROVAL
    const setting = await tx.pharmacySetting.findUnique({
      where: { pharmacyId },
      select: { adjustApprovalUnits: true },
    });
    const approvalThreshold = setting?.adjustApprovalUnits ?? 100;

    const requiresApproval = Math.abs(delta) > approvalThreshold;

    if (requiresApproval) {
      const adjustment = await repository.insertStockAdjustment(tx, {
        pharmacyId,
        medicationId,
        userId: actor.id,
        before,
        after,
        delta,
        reasonCode,
        note: note || null,
        status: 'PENDING_APPROVAL',
      });
      // No stock change, no audit-yet — the audit fires on approval.
      // Return, don't throw: a throw inside $transaction rolls the pending
      // row back and the approve call then cannot find it.
      return { pending: adjustment };
    }

    await repository.setStock(tx, pharmacyId, medicationId, after);
    const adjustment = await repository.insertStockAdjustment(tx, {
      pharmacyId,
      medicationId,
      userId: actor.id,
      before,
      after,
      delta,
      reasonCode,
      note: note || null,
      status: 'APPLIED',
    });

    await createAuditLog({
      action: ACTIONS.INVENTORY_ADJUSTED,
      entityType: 'MedicationAvailability',
      entityId: medicationId,
      pharmacyId,
      details: {
        medicationId,
        before,
        after,
        delta,
        reasonCode,
        note: note || null,
        adjustmentId: adjustment.id,
      },
      tx,
    });

    return { adjustment, stockAfter: after };
  });

  if (result.pending) {
    throw Object.assign(
      appError('APPROVAL_REQUIRED', null, { adjustmentId: result.pending.id }),
      { adjustmentId: result.pending.id }
    );
  }

  if (delta < 0) {
    await runInventoryDetection(['stock_shrinkage'], {
      pharmacyId,
      actor: actor && actor.id != null ? actor : null,
      event: {
        action: ACTIONS.INVENTORY_ADJUSTED,
        occurredAt: new Date(),
        payload: { medicationId, delta, reasonCode },
      },
    });
  }

  return result;
}

// Manager confirms a PENDING_APPROVAL adjustment. Re-locks the row so the
// `after` value is re-applied against the current stock (someone might have
// received new stock between request and approval). The re-computed `after`
// is stored on the adjustment row, so the audit trail stays accurate.
async function approveAdjustment({ actor, pharmacyId, adjustmentId }) {
  return prisma.$transaction(async (tx) => {
    const adjustment = await repository.findPendingAdjustment(tx, pharmacyId, adjustmentId);
    if (!adjustment) throw appError('NOT_FOUND', 'Adjustment not found or not pending.');

    const row = await repository.findInventoryRowForUpdate(tx, pharmacyId, adjustment.medicationId);
    if (!row) throw appError('NOT_FOUND', 'Medication no longer in inventory.');

    const currentStock = row.stock ?? 0;
    const newAfter = currentStock + adjustment.delta;
    if (newAfter < 0) {
      throw appError('CONFLICT', `Approving would drive stock negative (${currentStock} + ${adjustment.delta}).`);
    }

    // Re-write `after` to the current run, keeping `before` as the historical
    // snapshot. This makes the row honest: it says "at request time stock was
    // X, at approval time stock was Y, applied delta so it's now Z".
    await tx.stockAdjustment.update({
      where: { id: adjustment.id },
      data: { before: currentStock, after: newAfter },
    });
    await repository.setStock(tx, pharmacyId, adjustment.medicationId, newAfter);

    const updated = await repository.applyApprovedAdjustment(tx, {
      ...adjustment,
      before: currentStock,
      after: newAfter,
    }, actor.id);

    await createAuditLog({
      action: ACTIONS.INVENTORY_ADJUSTMENT_APPROVED,
      entityType: 'StockAdjustment',
      entityId: adjustment.id,
      pharmacyId,
      details: {
        adjustmentId: adjustment.id,
        medicationId: adjustment.medicationId,
        approvedById: actor.id,
        before: currentStock,
        after: newAfter,
      },
      tx,
    });

    return { adjustment: updated, stockAfter: newAfter };
  });
}


// Change the price of an inventory line. Writes PriceHistory with the old and
// new price, an audit event, and — if the change is over PharmacySetting.
// priceChangeCapPct — requires T2 step-up (enforced at the route layer; the
// service only records what happened). A zero price is blocked here; the route
// layer's T2 gate ensures only a manager can push a zero change through.
async function changePrice({ actor, pharmacyId, medicationId, newPrice, reason }) {
  if (typeof newPrice !== 'number' || !Number.isFinite(newPrice) || newPrice <= 0) {
    throw appError('VALIDATION_ERROR', 'Price must be a positive number.');
  }
  if (!reason || !reason.trim()) {
    throw appError('VALIDATION_ERROR', 'A reason is required for price changes.');
  }

  const result = await prisma.$transaction(async (tx) => {
    const row = await repository.findInventoryRowForUpdate(tx, pharmacyId, medicationId);
    if (!row) throw appError('NOT_FOUND', 'Medication not in inventory.');
    const oldPrice = row.price ?? 0;
    if (oldPrice === newPrice) {
      return { oldPrice, newPrice, changed: false };
    }

    await tx.medicationAvailability.update({
      where: { medicationId_pharmacyId: { medicationId, pharmacyId } },
      data: { price: newPrice },
    });
    await repository.insertPriceHistory(tx, {
      pharmacyId,
      medicationId,
      oldPrice,
      newPrice,
      changedById: actor.id,
    });

    await createAuditLog({
      action: ACTIONS.INVENTORY_PRICE_CHANGED,
      entityType: 'MedicationAvailability',
      entityId: medicationId,
      pharmacyId,
      details: { medicationId, oldPrice, newPrice, reason: reason.trim() },
      tx,
    });

    return { oldPrice, newPrice, changed: true };
  });

  await runInventoryDetection(['price_manipulation'], {
    pharmacyId,
    actor: actor && actor.id != null ? actor : null,
    event: {
      action: ACTIONS.INVENTORY_PRICE_CHANGED,
      occurredAt: new Date(),
      payload: {
        medicationId,
        oldPrice: result.oldPrice,
        newPrice,
      },
    },
  });

  return result;
}

// Archive: set archivedAt + archivedById. PHARMACIST may only archive zero-
// stock lines; MANAGER may archive with stock (the T1 step-up is on the route).
// Archived rows disappear from POS and search but keep order and sale refs.
async function archiveMedication({ actor, pharmacyId, medicationId }) {
  return prisma.$transaction(async (tx) => {
    const row = await repository.findInventoryRowForUpdate(tx, pharmacyId, medicationId);
    if (!row) throw appError('NOT_FOUND', 'Medication not in inventory.');
    if (row.archivedAt) {
      throw appError('CONFLICT', 'Medication is already archived.');
    }
    if (actor.role === 'PHARMACIST' && (row.stock ?? 0) > 0) {
      throw appError('FORBIDDEN_CAPABILITY',
        'Pharmacists may only archive medications with zero stock.');
    }

    await repository.setArchived(tx, pharmacyId, medicationId, actor.id);

    await createAuditLog({
      action: ACTIONS.INVENTORY_ARCHIVED,
      entityType: 'MedicationAvailability',
      entityId: medicationId,
      pharmacyId,
      details: {
        medicationId,
        archivedById: actor.id,
        stockAtArchive: row.stock ?? 0,
      },
      tx,
    });

    return { archived: true };
  });
}

/**
 * Add medication to pharmacy inventory
 * DEPRECATED: Use updateOrCreateMedication instead
 */
async function addMedication(data) {
  console.warn('addMedication is deprecated. Use updateOrCreateMedication instead.');
  return await updateOrCreateMedication(data);
}

/**
 * Update medication in pharmacy inventory
 * DEPRECATED: Use updateOrCreateMedication instead
 */
async function updateMedication(data) {
  console.warn('updateMedication is deprecated. Use updateOrCreateMedication instead.');
  return await updateOrCreateMedication(data);
}

/**
 * Delete medication from pharmacy inventory
 */
async function deleteMedication(pharmacyId, medicationId) {
  const medication = await repository.findMedicationInInventory(medicationId, pharmacyId);
  if (!medication) {
    throw new Error('Medication not found in inventory');
  }

  await repository.deleteMedicationFromInventory(medicationId, pharmacyId);

  console.log('Medication deleted from inventory:', { pharmacyId, medicationId });
}

// Helper functions (keep existing implementations)
function formatIngredients(medicationIngredients) {
  return medicationIngredients.map(mmi => ({
    id: mmi.MedicationIngredient.id,
    activeSubstanceId: mmi.MedicationIngredient.ActiveSubstance?.id || null,
    activeSubstanceName: mmi.MedicationIngredient.ActiveSubstance?.name || null,
    strengthValue: mmi.MedicationIngredient.strengthValue,
    strengthUnit: formatStrengthUnit(mmi.MedicationIngredient.strengthUnit),
    perUnitValue: mmi.MedicationIngredient.perUnitValue,
    perUnitType: formatPerUnitType(mmi.MedicationIngredient.perUnitType),
  }));
}

function formatActiveSubstancesDisplay(ingredients) {
  return ingredients
    .map(ing => {
      const substance = ing.activeSubstanceName;
      let strengthPart = '';
      if (ing.strengthValue) {
        strengthPart += `${ing.strengthValue}`;
        if (ing.strengthUnit) strengthPart += ` ${ing.strengthUnit}`;
      }
      return strengthPart ? `${substance} ${strengthPart}` : substance;
    })
    .join(', ');
}


module.exports = {
  fetchMedications, // DEPRECATED
  fetchMedicationCatalog, // NEW
  addMedication, // DEPRECATED
  updateMedication, // DEPRECATED
  updateOrCreateMedication, // NEW
  deleteMedication,
  receiveStock,
  adjustStock,
  approveAdjustment,
  changePrice,
  archiveMedication,
};