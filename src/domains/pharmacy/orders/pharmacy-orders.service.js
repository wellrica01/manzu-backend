/**
 * PHARMACY ORDERS SERVICE
 * 
 * Business logic for pharmacy order operations
 */

const repository = require('./pharmacy-orders.repository');
const prisma = require('../../../core/database/prisma');
const { evaluateInline } = require('../../../core/detection/evaluator');
const alert = require('../detection/alert.service');
const { currentActor } = require('../../../core/context/actor-context');
const { ACTIONS } = require('../../../core/audit/catalogue');
const { HTTP_STATUS } = require('../../../config/constants');
const { maskOrderContact } = require('./order-contact');
const { requiredCapabilitiesFor } = require('./order-capabilities');


/**
 * Server-side order status transition graph (G10).
 * Enforced in both single and bulk updates. Mirrors PLAN.md D1: every status that is
 * reachable for the delivery method is offered, whatever the current status is.
 *
 * @throws {Error} with `.status = 400` and `.code = 'INVALID_STATUS_TRANSITION'`
 */
const ALLOWED_TRANSITIONS = {
  // from -> [to...]
  CART: [],
  PENDING: [],
  PENDING_PRESCRIPTION: [],
  CONFIRMED: ['PROCESSING', 'READY_FOR_PICKUP', 'CANCELLED'],
  PROCESSING: ['SHIPPED', 'READY_FOR_PICKUP', 'CANCELLED'],
  SHIPPED: ['DELIVERED', 'CANCELLED'],
  READY_FOR_PICKUP: ['COMPLETED', 'CANCELLED'],
  DELIVERED: ['COMPLETED'],
  COMPLETED: [],
  CANCELLED: [],
};

function assertValidTransition(order, newStatus) {
  const current = order.status;
  if (current === newStatus) return; // no-op, handled by caller
  const allowed = ALLOWED_TRANSITIONS[current] ?? [];
  if (!allowed.includes(newStatus)) {
    const error = new Error(`Cannot move order from ${current} to ${newStatus}`);
    error.status = 400;
    error.code = 'INVALID_STATUS_TRANSITION';
    throw error;
  }
  // Delivery-method constraints
  if (newStatus === 'SHIPPED' || newStatus === 'DELIVERED') {
    if (order.deliveryMethod !== 'COURIER') {
      const error = new Error(`${newStatus} is only allowed for COURIER orders`);
      error.status = 400;
      error.code = 'INVALID_STATUS_TRANSITION';
      throw error;
    }
  }
  if (newStatus === 'READY_FOR_PICKUP' && order.deliveryMethod !== 'PICKUP') {
    const error = new Error('READY_FOR_PICKUP is only allowed for PICKUP orders');
    error.status = 400;
    error.code = 'INVALID_STATUS_TRANSITION';
    throw error;
  }
}


/**
 * Fetch orders for a pharmacy with filters and pagination
 */
async function fetchOrders(pharmacyId, { page = 1, limit = 20, search = '', status = '', date = '', deliveryMethod = '', capabilities = [] } = {}) {
  const skip = (page - 1) * limit;

  const baseWhere = {
    OrderItem: { some: { pharmacyId } },
    status: { notIn: ['CART', 'PENDING', 'PENDING_PRESCRIPTION', 'CANCELLED'] },
  };

  // Add search filter. Phone and email are searchable only by callers who
  // hold orders.contact.reveal; otherwise the masked response leaks via the
  // search oracle (Doc 2 section 3.3, handover V1).
  if (search) {
    const revealContact = Array.isArray(capabilities) && capabilities.includes('orders.contact.reveal');
    baseWhere.OR = [
      { name: { contains: search, mode: 'insensitive' } },
      { trackingCode: { contains: search, mode: 'insensitive' } },
    ];
    if (revealContact) {
      baseWhere.OR.push({ phone: { contains: search, mode: 'insensitive' } });
      baseWhere.OR.push({ email: { contains: search, mode: 'insensitive' } });
    }
  }

  // Add status filter
  if (status) {
    baseWhere.status = status;
  }

  // Add date filter
  if (date) {
    const startOfDay = new Date(date + 'T00:00:00.000Z');
    const endOfDay = new Date(date + 'T23:59:59.999Z');
    baseWhere.createdAt = { gte: startOfDay, lte: endOfDay };
  }

  // Add delivery method filter
  if (deliveryMethod) {
    baseWhere.deliveryMethod = deliveryMethod;
  }

  // Fetch orders and total
  const { orders, total } = await repository.findOrders(pharmacyId, { skip, limit, where: baseWhere });

  // Get all order IDs for S/N mapping
  const allPharmacyOrderIds = await repository.getAllOrderIds(pharmacyId);
  const orderPositionMap = new Map(
    allPharmacyOrderIds.map((o, index) => [o.id, index + 1])
  );

  // Format orders with enhanced medication info. Contact is masked unless
  // the caller holds orders.contact.reveal (Doc 2 §3.3).
  const reveal = Array.isArray(capabilities) && capabilities.includes('orders.contact.reveal');
  const formattedOrders = orders.map(order => ({
    id: order.id,
    sn: orderPositionMap.get(order.id),
    name: order.name,
    phone: order.phone,
    email: order.email,
    createdAt: order.createdAt,
    trackingCode: order.trackingCode,
    userIdentifier: order.userIdentifier,
    deliveryMethod: order.deliveryMethod,
    address: order.address,
    status: order.status,
    totalPrice: order.totalPrice,
    pharmacyAmount: order.pharmacyAmount,
    prescription: order.Prescription
      ? { id: order.Prescription.id, fileUrl: order.Prescription.fileUrl, status: order.Prescription.status }
      : null,
    items: order.OrderItem
      .filter(item => item.pharmacyId === pharmacyId)
      .map(item => {
        const medication = item.MedicationAvailability.Medication;
        
        // Build active substances with strength
        const activeSubstances = medication.Medication_MedicationIngredient
          .map(mi => {
            const ingredient = mi.MedicationIngredient;
            const substance = ingredient.ActiveSubstance.name;
            const strength = ingredient.strengthValue && ingredient.strengthUnit 
              ? ` ${ingredient.strengthValue}${ingredient.strengthUnit}`
              : '';
            return substance + strength;
          })
          .join(', ');

        return {
          id: item.id,
          medication: {
            brandName: medication.brandName,
            form: medication.form,
            packSize: medication.packSizeExpression && medication.packSizeUnit
              ? `${medication.packSizeExpression} ${medication.packSizeUnit}`
              : '',
            activeSubstances,
            displayName: `${medication.brandName} ${activeSubstances ? `(${activeSubstances})` : ''} ${medication.form ?? ''}`.trim(),
          },
          pharmacy: {
            name: item.MedicationAvailability.Pharmacy.name,
            address: item.MedicationAvailability.Pharmacy.address,
          },
          quantity: item.quantity,
          price: item.price,
        };
      }),
  })).map(o => (reveal ? o : maskOrderContact(o)));

  return {
    orders: formattedOrders,
    pagination: { page, limit, total, pages: Math.ceil(total / limit) },
  };
}

/**
 * Fetch single order by ID
 */
async function fetchOrderById(pharmacyId, orderId, capabilities = []) {
  const order = await repository.findOrderById(pharmacyId, orderId);

  if (!order) {
    const error = new Error('Order not found or you do not have access to this order');
    error.status = HTTP_STATUS.NOT_FOUND;
    throw error;
  }

  // Calculate S/N (serial number) for this pharmacy
  const allPharmacyOrderIds = await repository.getAllOrderIds(pharmacyId);
  const orderPositionMap = new Map(
    allPharmacyOrderIds.map((o, index) => [o.id, index + 1])
  );

  // Format the order
  const formattedOrder = {
    id: order.id,
    sn: orderPositionMap.get(order.id),
    name: order.name,
    phone: order.phone,
    email: order.email,
    createdAt: order.createdAt,
    updatedAt: order.updatedAt,
    trackingCode: order.trackingCode,
    userIdentifier: order.userIdentifier,
    deliveryMethod: order.deliveryMethod,
    address: order.address,
    status: order.status,
    totalPrice: order.totalPrice,
    pharmacyAmount: order.pharmacyAmount,
    paymentReference: order.paymentReference,
    paymentStatus: order.paymentStatus,
    paymentMethod: order.paymentMethod,
    paymentChannel: order.paymentChannel,
    filledAt: order.filledAt,
    cancelledAt: order.cancelledAt,
    cancelReason: order.cancelReason,
    
    prescription: order.Prescription
      ? { 
          id: order.Prescription.id, 
          fileUrl: order.Prescription.fileUrl, 
          status: order.Prescription.status,
          createdAt: order.Prescription.createdAt
        }
      : null,
    
    items: order.OrderItem.map(item => {
      const medication = item.MedicationAvailability.Medication;
      
      // Build active substances with strength
      const activeSubstances = medication.Medication_MedicationIngredient
        .map(mi => {
          const ingredient = mi.MedicationIngredient;
          const substance = ingredient.ActiveSubstance.name;
          const strength = ingredient.strengthValue && ingredient.strengthUnit 
            ? ` ${ingredient.strengthValue}${ingredient.strengthUnit}`
            : '';
          return substance + strength;
        })
        .join(', ');

      return {
        id: item.id,
        orderId: order.id,
        quantity: item.quantity,
        price: item.price,
        medication: {
          id: medication.id,
          brandName: medication.brandName,
          form: medication.form,
          packSize: medication.packSizeExpression && medication.packSizeUnit
            ? `${medication.packSizeExpression} ${medication.packSizeUnit}`
            : '',
          activeSubstances,
          displayName: `${medication.brandName} ${activeSubstances ? `(${activeSubstances})` : ''} ${medication.form ?? ''}`.trim(),
        },
      };
    }),
    
    pharmacy: order.OrderItem[0]?.MedicationAvailability?.Pharmacy || null,
  };

  const reveal = Array.isArray(capabilities) && capabilities.includes('orders.contact.reveal');
  return reveal ? formattedOrder : maskOrderContact(formattedOrder);
}

// P-12 hook #4: evaluate bulk_cancellation after a cancel/decline action.
// Called once per request (or once per bulk batch), never per order, so a
// 10-order bulk cancel delivers one alert. Best-effort; never throws.
async function runCancellationDetection({ pharmacyId }) {
  try {
    const actor = currentActor() || null;
    const actorCtx = actor && actor.id != null
      ? { id: actor.id, role: actor.role, label: `user:${actor.id}` }
      : null;
    const findings = await evaluateInline(['bulk_cancellation'], {
      pharmacyId,
      actor: actorCtx,
    });
    if (findings.length > 0) {
      await alert.deliver(findings, { pharmacyId, actor: actorCtx });
    }
  } catch (_) { /* detection is best-effort */ }
}

/**
 * Update order status
 *
 * G7: accepts cancelReason and restocks unpaid cancels (mirrors bulk behavior).
 * G10: enforces the transition graph before touching the order.
 * Idempotent: same-status updates are a no-op (prevents duplicate refunds).
 */
async function updateOrderStatus(orderId, status, pharmacyId, cancelReason, actor) {
  const refundService = require('../../../services/refundService');
  const { sendOrderRejectionNotification } = require('../../../utils/notifications');
  const { createAuditLog, ENTITY_TYPES } = require('../../../utils/audit-logger');
  const { ACTIONS } = require('../../../core/audit/catalogue');

  const order = await repository.findOrderForUpdate(orderId, pharmacyId);
  if (!order) {
    const error = new Error('Order not found for pharmacy');
    error.status = 404;
    error.code = 'ORDER_NOT_FOUND';
    throw error;
  }

  // Idempotent: same-status change is a no-op (bulk already has this check).
  if (order.status === status) {
    const error = new Error(`Order is already in ${status} status`);
    error.status = 409;
    error.code = 'STATUS_UNCHANGED';
    throw error;
  }

  // P-01 / Doc 2 section 4.2: capability depends on target status.
  // Shadow mode: enforces only when ORDER_CAPABILITY_ENFORCE=1. Old
  // call sites without an actor skip the check (backward compat).
  if (actor && Array.isArray(actor.capabilities)) {
    const required = requiredCapabilitiesFor(status, order);
    const missing = required.filter((c) => !actor.capabilities.includes(c));
    if (missing.length > 0) {
      if (process.env.ORDER_CAPABILITY_ENFORCE === '1') {
        const error = new Error(`Missing capability for ${status}: ${missing.join(', ')}`);
        error.status = 403;
        error.code = 'FORBIDDEN_CAPABILITY';
        error.details = { required: missing, status };
        throw error;
      }
      console.warn(`ORDER_CAPABILITY_SHADOW order=${orderId} status=${status} missing=${missing.join(',')}`);
    }
  }
  // G10: reject impossible transitions before doing any work.
  assertValidTransition(order, status);

  const isRejection = status === 'CANCELLED';
  const isPaidOrder = order.paymentStatus === 'PAID';
  const needsAutoRefund = isRejection && isPaidOrder;
  const reason = cancelReason || (needsAutoRefund ? 'Pharmacy rejected order' : 'Pharmacy cancelled order');

  if (needsAutoRefund) {
    console.log(`⚠️  Pharmacy ${pharmacyId} rejecting PAID order ${orderId} - initiating auto-refund...`);

    const updated = await prisma.$transaction(async (tx) => {
      const updateData = { status, cancelledAt: new Date(), cancelReason: reason };
      const updatedOrder = await repository.updateOrderStatusWithTransaction(orderId, pharmacyId, updateData, tx);

      for (const item of order.OrderItem) {
        await repository.restoreStock(item.medicationId, item.pharmacyId, item.quantity, tx);
      }

      const refund = await repository.createRefund({
        amount: order.totalPrice,
        reason,
        refundType: 'AUTOMATIC',
        status: 'PENDING',
        initiatedBy: pharmacyId,
        orderId
      }, tx);

      await createAuditLog({
        action: ACTIONS.PHARMACY_ORDER_REJECTED,
        entityType: ENTITY_TYPES.ORDER,
        entityId: orderId,
        // actor is sourced from currentActor() via runWithContext in authenticate
        // (see tests/create-audit-log-context.test.js)
        details: {
          pharmacyId,
          pharmacyName: order.Pharmacy?.name,
          refundId: refund.id,
          refundAmount: order.totalPrice.toString(),
          itemsCount: order.OrderItem.length,
          stockRestored: true
        },
        tx
      }).catch(err => console.warn('Failed to create audit log:', err));

      setImmediate(async () => {
        try { await sendOrderRejectionNotification(order, refund); }
        catch (err) { console.error('Failed to send rejection notification:', err); }
      });

      setImmediate(async () => {
        try { await refundService.processRefund(refund.id); }
        catch (err) { console.error('Failed to auto-process refund:', err); }
      });

      return updatedOrder;
    });

    await runCancellationDetection({ pharmacyId });
    return updated;
  }

  // Unpaid cancel: restock, no refund (mirrors bulk behavior).
  if (status === 'CANCELLED') {
    const updated = await prisma.$transaction(async (tx) => {
      const updatedOrder = await repository.updateOrderStatusWithTransaction(orderId, pharmacyId, {
        status,
        cancelledAt: new Date(),
        cancelReason: reason
      }, tx);

      for (const item of order.OrderItem) {
        await repository.restoreStock(item.medicationId, item.pharmacyId, item.quantity, tx);
      }

      await createAuditLog({
        action: ACTIONS.PHARMACY_ORDER_CANCELLED,
        entityType: ENTITY_TYPES.ORDER,
        entityId: orderId,
        // actor is sourced from currentActor() via runWithContext in authenticate
        // (see tests/create-audit-log-context.test.js)
        details: { pharmacyId, pharmacyName: order.Pharmacy?.name, reason, stockRestored: true },
        tx
      }).catch(err => console.warn('Failed to create audit log:', err));

      return updatedOrder;
    });

    await runCancellationDetection({ pharmacyId });
    return updated;
  }

  // Regular status update (PROCESSING / SHIPPED / DELIVERED / READY_FOR_PICKUP / COMPLETED).
  const updateData = { status };
  if (status === 'DELIVERED' || status === 'READY_FOR_PICKUP') {
    updateData.filledAt = new Date();
  }
  if (status === 'COMPLETED') {
    updateData.filledAt = order.filledAt ?? new Date();
  }

  const updatedOrder = await repository.updateOrderStatus(orderId, updateData);

  await createAuditLog({
    action: status === 'COMPLETED' ? ACTIONS.PHARMACY_ORDER_FULFILLED : ACTIONS.ORDER_UPDATED,
    entityType: ENTITY_TYPES.ORDER,
    entityId: orderId,
    before: { status: order.status },
    after: { status: updatedOrder.status },
  }).catch(err => console.warn('Failed to create audit log:', err));

  console.log('Order status updated:', { orderId, status: updatedOrder.status, filledAt: updatedOrder.filledAt, pharmacyId });

  return updatedOrder;
}

/**
 * Bulk update order status
 */
async function bulkUpdateOrderStatus(orderIds, status, pharmacyId, cancelReason, actor) {
  const refundService = require('../../../services/refundService');
  const { sendOrderRejectionNotification } = require('../../../utils/notifications');
  const { createAuditLog, ENTITY_TYPES } = require('../../../utils/audit-logger');

  const results = {
    successful: [],
    failed: []
  };

  // Process each order
  for (const orderId of orderIds) {
    try {
      const order = await repository.findOrderForUpdate(orderId, pharmacyId);

      if (!order) {
        results.failed.push({
          orderId,
          reason: 'Order not found for pharmacy'
        });
        continue;
      }

      // Check if already in this status
      if (order.status === status) {
        results.failed.push({
          orderId,
          reason: `Order already in ${status} status`
        });
        continue;
      }

      // P-01 / Doc 2 section 4.2: same per-order capability check as the
      // single-order route. Shadow mode mirrors updateOrderStatus.
      if (actor && Array.isArray(actor.capabilities)) {
        const required = requiredCapabilitiesFor(status, order);
        const missing = required.filter((c) => !actor.capabilities.includes(c));
        if (missing.length > 0) {
          if (process.env.ORDER_CAPABILITY_ENFORCE === '1') {
            results.failed.push({
              orderId,
              reason: `Missing capability for ${status}: ${missing.join(', ')}`,
            });
            continue;
          }
          console.warn(`ORDER_CAPABILITY_SHADOW bulk order=${orderId} status=${status} missing=${missing.join(',')}`);
        }
      }
      // G10: reject impossible transitions before doing any work.
      assertValidTransition(order, status);

      // Check if this is a rejection of a paid order
      const isRejection = status === 'CANCELLED';
      const isPaidOrder = order.paymentStatus === 'PAID';
      const needsAutoRefund = isRejection && isPaidOrder;

      if (needsAutoRefund) {
        console.log(`⚠️  Pharmacy ${pharmacyId} rejecting PAID order ${orderId} - initiating auto-refund...`);
        
        // Use transaction to ensure atomicity
        const updatedOrder = await prisma.$transaction(async (tx) => {
          const updateData = { 
            status,
            cancelledAt: new Date(),
            cancelReason: cancelReason || `Pharmacy rejected order (bulk action)`
          };

          const updated = await repository.updateOrderStatusWithTransaction(orderId, pharmacyId, updateData, tx);

          // Restore stock for all order items
          console.log(`📦 Restoring stock for ${order.OrderItem.length} items (Order ${orderId})...`);
          
          for (const item of order.OrderItem) {
            await repository.restoreStock(item.medicationId, item.pharmacyId, item.quantity, tx);
            console.log(`  ✅ Restored ${item.quantity}x ${item.MedicationAvailability.Medication.brandName}`);
          }

          // Create automatic refund
          console.log(`💰 Creating automatic refund for order ${orderId}...`);
          
          const refund = await repository.createRefund({
            amount: order.totalPrice,
            reason: cancelReason || `Pharmacy rejected order (bulk action)`,
            refundType: 'AUTOMATIC',
            status: 'PENDING',
            initiatedBy: pharmacyId,
            orderId: orderId
          }, tx);

          console.log(`✅ Refund created: ID ${refund.id}, Amount: ${order.totalPrice}`);

          // Create audit log
          await createAuditLog({
            action: ACTIONS.PHARMACY_ORDER_REJECTED,
            entityType: ENTITY_TYPES.ORDER,
            entityId: orderId,
            // actor is sourced from currentActor() via runWithContext in authenticate
            // (see tests/create-audit-log-context.test.js)
            details: {
              pharmacyId,
              pharmacyName: order.Pharmacy?.name,
              refundId: refund.id,
              refundAmount: order.totalPrice.toString(),
              itemsCount: order.OrderItem.length,
              stockRestored: true,
              bulkAction: true
            },
            tx
          }).catch(err => console.warn('Failed to create audit log:', err));

          // Send notifications (async)
          setImmediate(async () => {
            try {
              await sendOrderRejectionNotification(order, refund);
            } catch (error) {
              console.error(`Failed to send rejection notification for order ${orderId}:`, error);
            }
          });

          // Auto-process refund (async)
          setImmediate(async () => {
            try {
              console.log(`🤖 Auto-processing refund for order ${orderId}...`);
              await refundService.processRefund(refund.id);
            } catch (error) {
              console.error(`Failed to auto-process refund for order ${orderId}:`, error);
            }
          });

          console.log(`✅ Order ${orderId} rejected with auto-refund and stock restoration`);
          
          return updated;
        });

        results.successful.push({
          orderId,
          previousStatus: order.status,
          newStatus: status,
          refundInitiated: true,
          stockRestored: true
        });

      } else {
        // Normal status update (no refund needed)
        const updateData = { status };

        // Set filledAt timestamp for completed statuses
        if (status === 'DELIVERED' || status === 'READY_FOR_PICKUP') {
          updateData.filledAt = new Date();
        }

        // If cancelling non-paid order, still restore stock
        if (status === 'CANCELLED') {
          await prisma.$transaction(async (tx) => {
            await tx.order.update({
              where: { id: orderId },
              data: {
                ...updateData,
                cancelledAt: new Date(),
                cancelReason: cancelReason || `Pharmacy cancelled order (bulk action)`
              }
            });

            // Restore stock
            for (const item of order.OrderItem) {
              await repository.restoreStock(item.medicationId, item.pharmacyId, item.quantity, tx);
            }

            // Gap fix: this path wrote no audit event, so bulk_cancellation
            // could not see it.
            await createAuditLog({
              action: ACTIONS.PHARMACY_ORDER_CANCELLED,
              entityType: ENTITY_TYPES.ORDER,
              entityId: orderId,
              details: {
                pharmacyId,
                pharmacyName: order.Pharmacy?.name,
                reason: cancelReason || 'Pharmacy cancelled order (bulk action)',
                stockRestored: true,
                bulkAction: true,
              },
              tx,
            }).catch(err => console.warn('Failed to create audit log:', err));
          });

          results.successful.push({
            orderId,
            previousStatus: order.status,
            newStatus: status,
            refundInitiated: false,
            stockRestored: true
          });

        } else {
          // Regular status update
          await repository.updateOrderStatus(orderId, updateData);

          results.successful.push({
            orderId,
            previousStatus: order.status,
            newStatus: status,
            refundInitiated: false,
            stockRestored: false
          });
        }

        console.log(`Order ${orderId} status updated:`, { 
          orderId, 
          previousStatus: order.status,
          newStatus: status, 
          filledAt: updateData.filledAt,
          pharmacyId 
        });
      }

    } catch (error) {
      console.error(`❌ Error updating order ${orderId}:`, error);
      results.failed.push({
        orderId,
        reason: error.message || 'Unknown error'
      });
    }
  }

  console.log(`\n📊 Bulk update summary: ${results.successful.length} successful, ${results.failed.length} failed`);
  
  if (results.successful.length > 0) {
    console.log(`✅ Successfully updated orders: ${results.successful.map(r => r.orderId).join(', ')}`);
  }
  if (results.failed.length > 0) {
    console.log(`❌ Failed orders: ${results.failed.map(r => `${r.orderId} (${r.reason})`).join(', ')}`);
  }

  // One detection call for the whole batch — never per order, or a 10-order
  // cancel would deliver the same alert ten times.
  if (status === 'CANCELLED' && results.successful.length > 0) {
    await runCancellationDetection({ pharmacyId });
  }

  return results;
}

/**
 * Reject order and trigger automatic refund
 */
async function rejectOrder(orderId, pharmacyId, reason) {
  try {
    const { createAuditLog } = require('../../../utils/audit-logger');
    console.log(`🚫 Pharmacy ${pharmacyId} rejecting order ${orderId}...`);

    // Verify order belongs to pharmacy
    const order = await prisma.order.findUnique({
      where: { id: orderId },
      include: {
        OrderItem: {
          where: { pharmacyId: pharmacyId }
        }
      }
    });

    if (!order) {
      throw new Error(`Order ${orderId} not found`);
    }

    if (order.OrderItem.length === 0) {
      throw new Error(`Order ${orderId} does not belong to pharmacy ${pharmacyId}`);
    }

    if (order.status === 'CANCELLED') {
      throw new Error(`Order ${orderId} is already cancelled`);
    }

    if (order.status === 'DELIVERED') {
      throw new Error(`Cannot reject delivered order ${orderId}`);
    }

    // Update order status
    await prisma.order.update({
      where: { id: orderId },
      data: {
        status: 'CANCELLED',
        cancelledAt: new Date(),
        cancelReason: `Rejected by pharmacy: ${reason}`
      }
    });

    await createAuditLog({
      action: ACTIONS.PHARMACY_ORDER_REJECTED,
      entityType: 'Order',
      entityId: orderId,
      details: {
        pharmacyId,
        reason: `Rejected by pharmacy: ${reason}`,
      },
    }).catch(err => console.warn('Failed to create audit log:', err));

    console.log(`✅ Order ${orderId} cancelled`);

    // Trigger automatic refund if order was paid
    if (order.paymentStatus === 'PAID') {
      console.log(`💰 Triggering automatic refund for order ${orderId}...`);
      
      const refundService = require('../../../services/refundService');
      
      await refundService.createRefund({
        orderId: orderId,
        amount: order.totalPrice,
        reason: `Order rejected by pharmacy: ${reason}`,
        refundType: 'AUTOMATIC',
        initiatedBy: pharmacyId
      });

      console.log(`✅ Automatic refund triggered for order ${orderId}`);
    } else {
      console.log(`⚠️  Order ${orderId} was not paid, no refund needed`);
    }

    await runCancellationDetection({ pharmacyId });
    return order;

  } catch (error) {
    console.error('❌ Error rejecting order:', error);
    throw error;
  }
}

module.exports = {
  fetchOrders,
  fetchOrderById,
  updateOrderStatus,
  bulkUpdateOrderStatus,
  rejectOrder,
};