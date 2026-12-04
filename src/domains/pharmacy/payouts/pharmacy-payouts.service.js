/**
 * PHARMACY PAYOUTS SERVICE
 * 
 * Business logic for processing pharmacy payouts
 */

const repository = require('./pharmacy-payouts.repository');
const prisma = require('../../../core/database/prisma');
const axios = require('axios');
const { v4: uuidv4 } = require('uuid');
const { createAuditLog } = require('../../../utils/audit-logger');
const { reportError, ErrorCategory } = require('../../../utils/error-reporter');
const { ACTIONS } = require('../../../core/audit/catalogue');
const { evaluateInline } = require('../../../core/detection/evaluator');
const alert = require('../detection/alert.service');
const { getEffectiveRecipient, runPayoutRiskDetection } = require('../banking/pharmacy-banking.service');
const bankingRepo = require('../banking/pharmacy-banking.repository');

// Legacy alias kept so other call sites in this file keep working unchanged.
const AUDIT_ACTIONS = {
  PAYOUT_INITIATED: ACTIONS.PAYOUT_INITIATED,
  PAYOUT_COMPLETED: ACTIONS.PAYOUT_COMPLETED,
  PAYOUT_FAILED: ACTIONS.PAYOUT_FAILED,
  PAYOUT_RETRIED: ACTIONS.PAYOUT_RETRIED,
};

const ENTITY_TYPES = {
  PAYOUT: 'Payout',
  ORDER: 'Order',
};


// P-12 hook #6: payout_risk. Fires when a payout is initiated or held while a
// bank change is pending or in REVIEW. Best-effort; never blocks the payout.
async function runPayoutDetection({ pharmacyId, event }) {
  try {
    const findings = await evaluateInline(['payout_risk'], { pharmacyId, event });
    if (findings.length > 0) {
      await alert.deliver(findings, { pharmacyId, actor: null });
    }
  } catch (_) { /* detection is best-effort */ }
}

/**
 * Initiate Paystack transfer
 */
async function initiatePaystackTransfer(recipientCode, amount, reference, reason) {
  try {
    const response = await axios.post(
      'https://api.paystack.co/transfer',
      {
        source: 'balance',
        amount: Math.round(amount * 100), // Convert to kobo
        recipient: recipientCode,
        reason,
        reference,
      },
      {
        headers: {
          Authorization: `Bearer ${process.env.PAYSTACK_SECRET_KEY}`,
          'Content-Type': 'application/json',
        },
        timeout: 15000,
      }
    );

    if (response.data.status && response.data.data) {
      return {
        success: true,
        transferCode: response.data.data.transfer_code,
        reference: response.data.data.reference,
      };
    }

    return { 
      success: false, 
      error: response.data.message || 'Transfer initiation failed' 
    };
  } catch (error) {
    console.error('Paystack transfer error:', error.message);
    return {
      success: false,
      error: error.response?.data?.message || error.message || 'Transfer failed',
    };
  }
}

/**
 * Process batch payout for a pharmacy
 */
async function processBatchPayout(pharmacyId, orderIds) {
  console.log(`Processing batch payout for pharmacy ${pharmacyId}...`);

  // Get pharmacy banking details
  const pharmacy = await prisma.pharmacy.findUnique({
    where: { id: pharmacyId },
    select: {
      id: true,
      name: true,
    },
  });

  if (!pharmacy) {
    throw new Error(`Pharmacy ${pharmacyId} not found`);
  }

  // P-08 hold: never pay to a destination that is mid-change without going
  // through getEffectiveRecipient. held=true (REVIEW, no active) skips the
  // payout entirely and is visible as PAYOUT_HELD.
  const effective = await getEffectiveRecipient(pharmacyId);
  const openChange = await bankingRepo.findOpenBankChange(pharmacyId);
  const bankChangePending = Boolean(openChange);

  if (effective.held || !effective.recipientCode) {
    const reason = effective.held ? 'bank_change_review' : 'no_banking_setup';
    console.error(`Pharmacy ${pharmacy.name} payout held: ${reason}`);
    try {
      await createAuditLog({
        action: ACTIONS.PAYOUT_HELD,
        entityType: ENTITY_TYPES.PAYOUT,
        pharmacyId,
        details: { pharmacyId, reason, bankChangePending },
      });
    } catch (_) { /* best effort */ }

    await runPayoutRiskDetection({
      pharmacyId,
      action: ACTIONS.PAYOUT_HELD,
      bankChangePending,
      bankChangeInReview: effective.bankReviewRequired,
    });

    // Report to admin
    
    // Report to admin
    reportError(error, {
      category: ErrorCategory.SYSTEM,
      customContext: {
        pharmacyId,
        pharmacyName: pharmacy.name,
        orderCount: orderIds.length,
      },
    });
    
    throw error;
  }

  // Calculate total payout amount
  const orders = await prisma.order.findMany({
    where: {
      id: { in: orderIds },
      pharmacyId,
      status: 'COMPLETED',
      payoutStatus: 'PENDING',
    },
  });

  if (orders.length === 0) {
    throw new Error('No eligible orders found for payout');
  }

  const totalAmount = orders.reduce((sum, order) => sum + (order.pharmacyAmount || 0), 0);
  const payoutReference = `PAYOUT_${pharmacyId}_${Date.now()}_${uuidv4().slice(0, 8)}`;

  // Create payout record and initiate transfer
  const result = await prisma.$transaction(async (tx) => {
    // Create payout record
    const payout = await repository.createPayout(
      {
        pharmacyId,
        amount: totalAmount,
        orderIds,
        reference: payoutReference,
      },
      tx
    );

    // Update orders to PROCESSING status
    await repository.updateOrdersPayoutStatus(
      orderIds,
      'PROCESSING',
      {
        payoutReference: payoutReference,
        payoutInitiatedAt: new Date(),
      },
      tx
    );

    // Audit log
    await createAuditLog({
      action: AUDIT_ACTIONS.PAYOUT_INITIATED,
      entityType: ENTITY_TYPES.PAYOUT,
      entityId: payout.id,
      details: {
        pharmacyId,
        bankChangePending,
        bankChangeInReview: effective.bankReviewRequired,
        pharmacyName: pharmacy.name,
        amount: totalAmount.toString(),
        orderCount: orderIds.length,
        reference: payoutReference,
      },
      tx,
    });

    return payout;
  });

    await runPayoutRiskDetection({
    pharmacyId,
    action: ACTIONS.PAYOUT_INITIATED,
    bankChangePending,
    bankChangeInReview: effective.bankReviewRequired,
  });


  // Initiate Paystack transfer (outside transaction to avoid long locks)
  const transfer = await initiatePaystackTransfer(
    effective.recipientCode,
    totalAmount,
    payoutReference,
    `Payout for ${orders.length} order(s) - ${pharmacy.name}`
  );

  if (transfer.success) {
    // Update payout status to PROCESSING
    await prisma.$transaction(async (tx) => {
      await repository.updatePayoutStatus(
        result.id,
        'PROCESSING',
        {
          paystackResponse: transfer,
        },
        tx
      );
    });

    console.log(`✅ Payout initiated successfully: ${payoutReference}`);
    return { success: true, payout: result, transfer };
  } else {
    // Transfer failed - mark as FAILED
    await prisma.$transaction(async (tx) => {
      await repository.updatePayoutStatus(
        result.id,
        'FAILED',
        {
          failureReason: transfer.error,
        },
        tx
      );

      // Revert orders back to PENDING
      await repository.updateOrdersPayoutStatus(
        orderIds,
        'PENDING',
        {
          payoutReference: null,
          payoutInitiatedAt: null,
        },
        tx
      );

      // Audit log
      await createAuditLog({
        action: AUDIT_ACTIONS.PAYOUT_FAILED,
        entityType: ENTITY_TYPES.PAYOUT,
        entityId: result.id,
        details: {
          pharmacyId,
          amount: totalAmount.toString(),
          error: transfer.error,
        },
        tx,
      });
    });

    console.error(`❌ Payout failed: ${transfer.error}`);
    
    // Report error
    reportError(new Error(transfer.error), {
      category: ErrorCategory.SYSTEM,
      customContext: {
        pharmacyId,
        pharmacyName: pharmacy.name,
        amount: totalAmount,
        reference: payoutReference,
      },
    });

    throw new Error(`Payout failed: ${transfer.error}`);
  }
}

/**
 * Handle payout webhook (called from Paystack webhook)
 */
async function handlePayoutWebhook(eventData) {
  const { reference, status, recipient_code } = eventData;

  console.log(`Webhook received for payout: ${reference}, status: ${status}`);

  const payout = await repository.findPayoutByReference(reference);

  if (!payout) {
    console.error(`Payout not found for reference: ${reference}`);
    return;
  }

  if (status === 'success') {
    // Mark payout as COMPLETED
    await prisma.$transaction(async (tx) => {
      await repository.updatePayoutStatus(
        payout.id,
        'COMPLETED',
        {
          completedAt: new Date(),
          paystackResponse: eventData,
        },
        tx
      );

      // Update all related orders
      await repository.updateOrdersPayoutStatus(
        payout.orderIds,
        'COMPLETED',
        {
          payoutCompletedAt: new Date(),
        },
        tx
      );

      // Audit log
      await createAuditLog({
        action: AUDIT_ACTIONS.PAYOUT_COMPLETED,
        entityType: ENTITY_TYPES.PAYOUT,
        entityId: payout.id,
        details: {
          pharmacyId: payout.pharmacyId,
          amount: payout.amount.toString(),
          orderCount: payout.orderIds.length,
          reference,
        },
        tx,
      });
    });

    console.log(`✅ Payout completed: ${reference}`);
  } else if (status === 'failed') {
    // Mark payout as FAILED
    await prisma.$transaction(async (tx) => {
      await repository.updatePayoutStatus(
        payout.id,
        'FAILED',
        {
          failureReason: eventData.message || 'Transfer failed',
          paystackResponse: eventData,
        },
        tx
      );

      // Revert orders to PENDING for retry
      await repository.updateOrdersPayoutStatus(
        payout.orderIds,
        'PENDING',
        {
          payoutReference: null,
        },
        tx
      );

      // Audit log
      await createAuditLog({
        action: AUDIT_ACTIONS.PAYOUT_FAILED,
        entityType: ENTITY_TYPES.PAYOUT,
        entityId: payout.id,
        details: {
          pharmacyId: payout.pharmacyId,
          amount: payout.amount.toString(),
          error: eventData.message,
          reference,
        },
        tx,
      });
    });

    console.error(`❌ Payout failed: ${reference}`);
    
    // Report error
    reportError(new Error(eventData.message || 'Payout failed'), {
      category: ErrorCategory.SYSTEM,
      customContext: {
        pharmacyId: payout.pharmacyId,
        pharmacyName: payout.Pharmacy.name,
        amount: payout.amount,
        reference,
      },
    });
  }
}

/**
 * Retry failed payout
 */
async function retryFailedPayout(payoutId) {
  const payout = await prisma.payout.findUnique({
    where: { id: payoutId },
    include: {
      Pharmacy: {
        select: {
          name: true,
        },
      },
    },
  });

  if (!payout) {
    throw new Error('Payout not found');
  }

  if (payout.status !== 'FAILED') {
    throw new Error('Only failed payouts can be retried');
  }

  // P-08 hold: a retry during a bank change is exactly the window to protect.
  const effective = await getEffectiveRecipient(payout.pharmacyId);
  const openChange = await bankingRepo.findOpenBankChange(payout.pharmacyId);
  const bankChangePending = Boolean(openChange);

  if (effective.held || !effective.recipientCode) {
    const reason = effective.held ? 'bank_change_review' : 'no_banking_setup';
    await createAuditLog({
      action: ACTIONS.PAYOUT_HELD,
      entityType: ENTITY_TYPES.PAYOUT,
      entityId: payoutId,
      pharmacyId: payout.pharmacyId,
      details: { pharmacyId: payout.pharmacyId, reason, retry: true, bankChangePending },
    }).catch(() => {});

    await runPayoutRiskDetection({
      pharmacyId: payout.pharmacyId,
      action: ACTIONS.PAYOUT_HELD,
      bankChangePending,
      bankChangeInReview: effective.bankReviewRequired,
    });

    throw new Error('Payout held: bank destination change in progress');
  }

  // Create new reference for retry
  const retryReference = `${payout.reference}_RETRY_${Date.now()}`;

  // Initiate transfer
  const transfer = await initiatePaystackTransfer(
    effective.recipientCode,
    payout.amount,
    retryReference,
    `Retry: ${payout.Pharmacy.name}`
  );

  if (transfer.success) {
    await prisma.$transaction(async (tx) => {
      await repository.updatePayoutStatus(
        payoutId,
        'PROCESSING',
        {
          reference: retryReference,
          paystackResponse: transfer,
        },
        tx
      );

      await repository.updateOrdersPayoutStatus(
        payout.orderIds,
        'PROCESSING',
        {
          payoutReference: retryReference,
        },
        tx
      );

      await createAuditLog({
        action: AUDIT_ACTIONS.PAYOUT_RETRIED,
        entityType: ENTITY_TYPES.PAYOUT,
        entityId: payoutId,
        details: {
          originalReference: payout.reference,
          retryReference,
          pharmacyId: payout.pharmacyId,
        },
        tx,
      });
    });

    console.log(`✅ Payout retry initiated: ${retryReference}`);
    return { success: true, reference: retryReference };
  } else {
    console.error(`❌ Payout retry failed: ${transfer.error}`);
    throw new Error(`Retry failed: ${transfer.error}`);
  }
}

/**
 * Get payout summary for pharmacy dashboard
 */
async function getPayoutSummary(pharmacyId) {
  return await repository.getPayoutSummary(pharmacyId);
}

/**
 * Get payout history for pharmacy
 */
async function getPayoutHistory(pharmacyId, pagination) {
  return await repository.getPayoutHistory(pharmacyId, pagination);
}

/**
 * Get orders pending payout
 */
async function getOrdersPendingPayout(pharmacyId) {
  return await repository.findOrdersReadyForPayout(pharmacyId);
}

module.exports = {
  processBatchPayout,
  handlePayoutWebhook,
  retryFailedPayout,
  getPayoutSummary,
  getPayoutHistory,
  getOrdersPendingPayout,
};