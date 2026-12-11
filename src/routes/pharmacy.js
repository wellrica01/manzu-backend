const express = require('express');
const bcrypt = require('bcrypt'); // ADD THIS
const prisma = require('../core/database/prisma');
const pharmacyOrdersService = require('../domains/pharmacy/orders/pharmacy-orders.service');
const pharmacyMedicationsService = require('../domains/pharmacy/medications/pharmacy-medications.service');
const pharmacyUsersService = require('../domains/pharmacy/users/pharmacy-users.service');
const pharmacyProfileService = require('../domains/pharmacy/profile/pharmacy-profile.service');
const pharmacyAnalyticsService = require('../domains/pharmacy/analytics/pharmacy-analytics.service');
const pharmacyDashboardService = require('../domains/pharmacy/dashboard/pharmacy-dashboard.service');
const pharmacySalesService = require('../domains/pharmacy/sales/pharmacy-sales.service');
const pharmacyBankingService = require('../domains/pharmacy/banking/pharmacy-banking.service');
const pharmacyPayoutsService = require('../domains/pharmacy/payouts/pharmacy-payouts.service');
const pharmacyPushService = require('../domains/pharmacy/push/push.service');
const pharmacySettingsService = require('../domains/pharmacy/settings/settings.service');
const { validateRegisterPushToken, validatePushTokenParam } = require('../domains/pharmacy/push/push.validation');
const { validateFetchOrders, validateUpdateOrder, 
  validateFetchMedications, validateAddMedication, validateBulkUpdateOrders, validateUpdateMedication, 
  validateDeleteMedication, validateFetchUsers, validateRegisterDevice, validateOrderId } = require('../utils/validation');
const { settingsPatchSchema } = require('../utils/adminValidation');
const { authenticatePharmacy, authorizeRoles } = require('../middleware/auth');
const { requireCapability } = require('../core/authz/require-capability');
const { requireStepUp } = require('../core/authz/require-stepup');
const { publicRoute } = require('../core/authz/public-route');
const { shape } = require('../core/authz/shapers/dashboard');
const { sendError } = require('../core/errors/send-error');
const { checkCapability } = require('../core/authz/check-capability');
const { can } = require('../core/authz/can');
const { actorFromRequest } = require('../core/authz/require-capability');
const activityRouter = require('./pharmacy-activity');

const { PAYMENT_METHODS, normalizePaymentMethod } = require('../domains/pharmacy/sales/payment-methods');
const router = express.Router();
const supabase = require('../utils/supabaseClient')

const multer = require('multer');
const { createClient } = require('@supabase/supabase-js');


// Configure multer for memory storage
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024 }, // 5MB limit
  fileFilter: (req, file, cb) => {
    if (file.mimetype.startsWith('image/')) {
      cb(null, true);
    } else {
      cb(new Error('Only image files are allowed'));
    }
  }
});

console.log('Loaded pharmacy.js version: 2025-06-19-v3 (deep linking support)');



// ======================
// BANKING ROUTES (P-08, Doc 2 S6.1)
// ======================
//
// All routes here are MANAGER only, and carry requireCapability so the
// route-policy test passes. setup/update and cancel-change require T3
// (step-up) because they change the money destination; verify is T2 because
// it is a read-only lookup against Paystack.
//
// Every response carries only bankAccountLast4, never the full number.
// Every audit row carries only last4 - the service enforces this and the
// redaction test pins it.

// GET /pharmacy/banking/banks - list of Nigerian banks (cached 1h in service)
router.get('/banking/banks', authenticatePharmacy, authorizeRoles('MANAGER'), requireCapability('banking.view', { tier: 'T0', rate: 'read' }), async (req, res) => {
  try {
    const banks = await pharmacyBankingService.getNigerianBanks();
    res.status(200).json({ banks });
  } catch (error) {
    console.error('Fetch banks error:', error);
    res.status(500).json({ message: 'Internal server error', requestId: req.requestId });
  }
});

// GET /pharmacy/banking/status - masked active + open pending change
router.get('/banking/status', authenticatePharmacy, authorizeRoles('MANAGER'), requireCapability('banking.view', { tier: 'T0', rate: 'read' }), async (req, res) => {
  try {
    const status = await pharmacyBankingService.getBankingStatus(req.user.pharmacyId);
    res.status(200).json(status);
  } catch (error) {
    console.error('Banking status error:', error);
    res.status(500).json({ message: 'Internal server error', requestId: req.requestId });
  }
});

// POST /pharmacy/banking/setup - first-time destination (P-D2: activates
// immediately if name match is MATCH or PARTIAL, otherwise REVIEW)
router.post('/banking/setup', authenticatePharmacy, authorizeRoles('MANAGER'), requireCapability('banking.update', { tier: 'T3', rate: 'bank_update' }), requireStepUp('banking.update'), async (req, res) => {
  try {
    const { accountNumber, bankCode, bankName } = req.body || {};
    if (!accountNumber || !bankCode || !bankName) {
      return res.status(400).json({ error: 'VALIDATION_ERROR', message: 'Account number, bank code, and bank name are required' });
    }
    const result = await pharmacyBankingService.requestBankChange(
      req.user.pharmacyId,
      { id: req.user.userId, pharmacyId: req.user.pharmacyId, role: req.user.role },
      { accountNumber, bankCode, bankName, kind: 'SETUP' }
    );
    res.status(200).json({ message: 'Banking setup requested', ...result });
  } catch (error) {
    return sendBankError(res, error, req.requestId);
  }
});

// PUT /pharmacy/banking/update - change destination (holds for bankHoldHours
// before activating; payouts keep going to the old active destination)
router.put('/banking/update', authenticatePharmacy, authorizeRoles('MANAGER'), requireCapability('banking.update', { tier: 'T3', rate: 'bank_update' }), requireStepUp('banking.update'), async (req, res) => {
  try {
    const { accountNumber, bankCode, bankName } = req.body || {};
    if (!accountNumber || !bankCode || !bankName) {
      return res.status(400).json({ error: 'VALIDATION_ERROR', message: 'Account number, bank code, and bank name are required' });
    }
    const result = await pharmacyBankingService.requestBankChange(
      req.user.pharmacyId,
      { id: req.user.userId, pharmacyId: req.user.pharmacyId, role: req.user.role },
      { accountNumber, bankCode, bankName, kind: 'UPDATE' }
    );
    res.status(200).json({ message: 'Bank change requested', ...result });
  } catch (error) {
    return sendBankError(res, error, req.requestId);
  }
});

// POST /pharmacy/banking/verify - pre-save account lookup (manager only, throttled 5/day).
// No step-up here: it only resolves an account name and changes nothing. The PIN (and, for
// setup/update, the device signature) is asked once, when the account is actually saved.
router.post('/banking/verify', authenticatePharmacy, authorizeRoles('MANAGER'), requireCapability('banking.update', { tier: 'T2', rate: 'bank_verify' }), async (req, res) => {
  try {
    const { accountNumber, bankCode } = req.body || {};
    if (!accountNumber || !bankCode) {
      return res.status(400).json({ error: 'VALIDATION_ERROR', message: 'Account number and bank code are required' });
    }
    const verification = await pharmacyBankingService.verifyBankAccount(accountNumber, bankCode);
    if (!verification.success) {
      return res.status(400).json({ error: 'BANK_INVALID_ACCOUNT', message: verification.error || 'Account verification failed' });
    }
    return res.status(200).json({
      message: 'Account verified successfully',
      accountName: verification.accountName,
      bankAccountLast4: String(verification.accountNumber).slice(-4),
    });
  } catch (error) {
    return sendBankError(res, error, req.requestId);
  }
});

// POST /pharmacy/banking/cancel-change - cancel the open pending change (T2)
router.post('/banking/cancel-change', authenticatePharmacy, authorizeRoles('MANAGER'), requireCapability('banking.update', { tier: 'T2', rate: 'bank_update' }), requireStepUp('banking.update'), async (req, res) => {
  try {
    const { changeId } = req.body || {};
    if (!Number.isInteger(changeId)) {
      return res.status(400).json({ error: 'VALIDATION_ERROR', message: 'changeId must be an integer' });
    }
    const cancelled = await pharmacyBankingService.cancelBankChange(
      req.user.pharmacyId,
      { id: req.user.userId, pharmacyId: req.user.pharmacyId, role: req.user.role },
      changeId
    );
    res.status(200).json({ message: 'Bank change cancelled', change: shapeBankChange(cancelled) });
  } catch (error) {
    return sendBankError(res, error, req.requestId);
  }
});

// ---- Helpers for the banking routes ----

function shapeBankChange(row) {
  if (!row) return null;
  return {
    id: row.id,
    kind: row.kind,
    status: row.status,
    bankName: row.newBankName,
    bankAccountLast4: row.newAccountLast4,
    accountName: row.newAccountName,
    nameMatch: row.nameMatch,
    holdUntil: row.holdUntil,
  };
}

function sendBankError(res, error, requestId) {
  const status = Number.isInteger(error && error.status) ? error.status : 500;
  const isServer = status >= 500;
  if (error && typeof error.retryAfterMs === 'number' && error.retryAfterMs > 0) {
    res.setHeader('Retry-After', String(Math.max(1, Math.ceil(error.retryAfterMs / 1000))));
  }
  const body = {
    error: (error && error.code) || (isServer ? 'SERVER_ERROR' : 'REQUEST_ERROR'),
    message: isServer ? 'Internal server error' : (error && error.message) || 'Request failed',
  };
  if (isServer && requestId) body.requestId = requestId;
  if (error && typeof error.retryAfterMs === 'number' && error.retryAfterMs > 0) {
    body.retryAfterSeconds = Math.max(1, Math.ceil(error.retryAfterMs / 1000));
  }
  return res.status(status).json(body);
}

// ======================
// PAYOUT ROUTES
// ======================

// GET /pharmacy/payouts/summary - Get payout summary
router.get('/payouts/summary', authenticatePharmacy, authorizeRoles('MANAGER'), requireCapability('payouts.view', { tier: 'T0', rate: 'read' }), async (req, res) => {
  try {
    const summary = await pharmacyPayoutsService.getPayoutSummary(req.user.pharmacyId);
    res.status(200).json({
      message: 'Payout summary fetched',
      ...summary,
    });
  } catch (error) {
    console.error('Payout summary error:', error);
    res.status(500).json({
      message: 'Internal server error',
      requestId: req.requestId,
    });
  }
});

// GET /pharmacy/payouts/history - Get payout history
router.get('/payouts/history', authenticatePharmacy, authorizeRoles('MANAGER'), requireCapability('payouts.view', { tier: 'T0', rate: 'read' }), async (req, res) => {
  try {
    const { page = 1, limit = 20 } = req.query;

    const result = await pharmacyPayoutsService.getPayoutHistory(
      req.user.pharmacyId,
      { page: parseInt(page), limit: parseInt(limit) }
    );

    res.status(200).json({
      message: 'Payout history fetched',
      ...result,
    });
  } catch (error) {
    console.error('Payout history error:', error);
    res.status(500).json({
      message: 'Internal server error',
      requestId: req.requestId,
    });
  }
});

// GET /pharmacy/orders/pending-payout - Get orders awaiting payout
router.get('/orders/pending-payout', authenticatePharmacy, authorizeRoles('MANAGER'), requireCapability('payouts.view', { tier: 'T0', rate: 'read' }), async (req, res) => {
  try {
    const orders = await pharmacyPayoutsService.getOrdersPendingPayout(req.user.pharmacyId);
    
    // Calculate totals
    const totalAmount = orders.reduce((sum, order) => sum + (order.pharmacyAmount || 0), 0);
    const totalOrders = orders.length;

    res.status(200).json({
      message: 'Pending payout orders fetched',
      orders,
      summary: {
        totalOrders,
        totalAmount,
      },
    });
  } catch (error) {
    console.error('Pending payout orders error:', error);
    res.status(500).json({
      message: 'Internal server error',
      requestId: req.requestId,
    });
  }
});

// GET /pharmacy/earnings/analytics - Get earnings analytics
router.get('/earnings/analytics', authenticatePharmacy, authorizeRoles('MANAGER'), requireCapability('payouts.view', { tier: 'T0', rate: 'read' }), async (req, res) => {
  try {
    const { period = 'week' } = req.query; // week, month, year

    let startDate = new Date();
    
    if (period === 'week') {
      startDate.setDate(startDate.getDate() - 7);
    } else if (period === 'month') {
      startDate.setMonth(startDate.getMonth() - 1);
    } else if (period === 'year') {
      startDate.setFullYear(startDate.getFullYear() - 1);
    }


    // Get completed orders in period
    const completedOrders = await prisma.order.findMany({
      where: {
        pharmacyId: req.user.pharmacyId,
        status: 'COMPLETED',
        filledAt: {
          gte: startDate,
        },
      },
      select: {
        pharmacyAmount: true,
        totalPrice: true,
        platformFee: true,
        filledAt: true,
      },
    });

    // Get completed payouts in period
    const completedPayouts = await prisma.payout.findMany({
      where: {
        pharmacyId: req.user.pharmacyId,
        status: 'COMPLETED',
        completedAt: {
          gte: startDate,
        },
      },
    });

    const totalEarnings = completedOrders.reduce(
      (sum, order) => sum + (order.pharmacyAmount || 0), 
      0
    );

    const totalPaid = completedPayouts.reduce(
      (sum, payout) => sum + parseFloat(payout.amount), 
      0
    );

    const pendingPayout = totalEarnings - totalPaid;

    res.status(200).json({
      message: 'Earnings analytics fetched',
      period,
      totalEarnings,
      totalPaid,
      pendingPayout,
      orderCount: completedOrders.length,
      payoutCount: completedPayouts.length,
    });
  } catch (error) {
    console.error('Earnings analytics error:', error);
    res.status(500).json({
      message: 'Internal server error',
      requestId: req.requestId,
    });
  }
});



// POST /pharmacy/profile/logo - Upload pharmacy logo
router.post('/profile/logo', 
  authenticatePharmacy, 
  authorizeRoles('MANAGER'), 
  requireCapability('profile.logo', { tier: 'T0', rate: 'upload' }),
  upload.single('logo'),
  async (req, res) => {
    try {
      if (!req.file) {
        return res.status(400).json({ message: 'No logo file provided' });
      }

      const { pharmacyId } = req.user;
      const file = req.file;
      
      // Generate unique filename
      const fileExt = file.originalname.split('.').pop();
      const fileName = `pharmacy-logos/${pharmacyId}-${Date.now()}.${fileExt}`;

      // Upload to Supabase Storage
      const { data: uploadData, error: uploadError } = await supabase.storage
        .from('pharmacy-assets') // Your bucket name
        .upload(fileName, file.buffer, {
          contentType: file.mimetype,
          upsert: true
        });

      if (uploadError) {
        console.error('Supabase upload error:', uploadError);
        throw new Error('Failed to upload logo to storage');
      }

      // Get public URL
      const { data: { publicUrl } } = supabase.storage
        .from('pharmacy-assets')
        .getPublicUrl(fileName);

      // Get old logo URL to delete later
      const pharmacy = await prisma.pharmacy.findUnique({
        where: { id: pharmacyId },
        select: { logoUrl: true }
      });

      // Update pharmacy with new logo URL
      await prisma.pharmacy.update({
        where: { id: pharmacyId },
        data: { logoUrl: publicUrl }
      });

      // Delete old logo if exists
      if (pharmacy.logoUrl) {
        const oldFileName = pharmacy.logoUrl.split('/').pop();
        await supabase.storage
          .from('pharmacy-assets')
          .remove([`pharmacy-logos/${oldFileName}`]);
      }

      res.status(200).json({
        message: 'Logo updated successfully',
        logoUrl: publicUrl
      });

    } catch (error) {
      console.error('Logo upload error:', error);
      res.status(500).json({
        message: 'Internal server error',
        requestId: req.requestId,
      });
    }
  }
);


// GET /pharmacy/orders - Fetch orders for pharmacy (new schema)
router.get('/orders', authenticatePharmacy, requireCapability('orders.view', { tier: 'T0', rate: 'read' }), async (req, res) => {
  try {
    const { error, value } = validateFetchOrders(req.query);
    if (error) {
      console.error('Validation error:', error.details.map(d => d.message).join(', '));
      return res.status(400).json({ 
        message: 'Invalid query parameters', 
        errors: error.details.map(d => d.message) 
      });
    }

    const result = await pharmacyOrdersService.fetchOrders(req.user.pharmacyId, {
      page: value.page,
      limit: value.limit,
      search: value.search,
      status: value.status,
      date: value.date,
      deliveryMethod: value.deliveryMethod,
      type: 'pharmacy_user', capabilities: req.user.capabilities || [],
    });

    res.status(200).json(result);
  } catch (error) {
    console.error('Pharmacy orders error:', { message: error.message, stack: error.stack });
    res.status(500).json({
      message: 'Internal server error',
      requestId: req.requestId,
    });
  }
});



// PATCH /pharmacy/orders/bulk - Bulk update order statuses
router.patch('/orders/bulk', authenticatePharmacy, requireCapability('orders.bulk', { tier: 'T1', rate: 'bulk' }), async (req, res) => {
  try {
    const { orderIds, status, cancelReason } = req.body;

    // Validate input
    const { error } = validateBulkUpdateOrders({ orderIds, status, cancelReason });
    if (error) {
      console.error('Validation error:', error.details.map(d => d.message).join(', '));
      return res.status(400).json({ 
        message: 'Invalid bulk update data',
        errors: error.details.map(d => d.message)
      });
    }

    const results = await pharmacyOrdersService.bulkUpdateOrderStatus(
      orderIds, 
      status, 
      req.user.pharmacyId,
      cancelReason,
      req.user
    );

    res.status(200).json({
      message: `Bulk update completed: ${results.successful.length} updated, ${results.failed.length} failed`,
      results
    });
  } catch (error) {
    console.error('Bulk order update error:', { message: error.message, stack: error.stack });
    res.status(500).json({
      message: 'Internal server error',
      requestId: req.requestId,
    });
  }
});



router.get('/orders/:orderId', authenticatePharmacy, requireCapability('orders.view', { tier: 'T0', rate: 'read' }), async (req, res) => {
  try {
    const { orderId } = req.params;
    
    // Validate orderId
    const { error } = validateOrderId({ orderId: Number(orderId) });
    if (error) {
      console.error('Validation error:', error.message);
      const { sendError } = require('../core/errors/send-error');
      return sendError(res, 400, 'VALIDATION_ERROR', 'Invalid order ID', { details: error.message });
    }
    
    // Fetch order using service
    const order = await pharmacyOrdersService.fetchOrderById(
      req.user.pharmacyId, 
      Number(orderId),
      req.user.capabilities || []
    );
    
    res.status(200).json(order);
  } catch (error) {
    console.error('Fetch single order error:', { message: error.message, stack: error.stack });
    
    // Handle 404 specifically
    if (error.status === 404) {
      return res.status(404).json({ 
        message: error.message 
      });
    }
    
    res.status(500).json({
      message: 'Internal server error',
      requestId: req.requestId,
    });
  }
});


// PATCH /pharmacy/orders/:orderId - Update order status
router.patch('/orders/:orderId', authenticatePharmacy, requireCapability('orders.progress', { tier: 'T0', rate: 'write' }), async (req, res) => {
  try {
    const { orderId } = req.params;
    const { status, cancelReason } = req.body;

    const { error } = validateUpdateOrder({ orderId, status, cancelReason });
    if (error) {
      return res.status(400).json({
        message: error.message,
        errors: error.details.map(d => d.message),
      });
    }

    const updatedOrder = await pharmacyOrdersService.updateOrderStatus(
      Number(orderId),
      status,
      req.user.pharmacyId,
      cancelReason,
      req.user
    );
    res.status(200).json({ message: 'Order status updated', order: updatedOrder });
  } catch (error) {
    if (error.code === 'INVALID_STATUS_TRANSITION') {
      return res.status(400).json({ message: error.message, error: 'INVALID_STATUS_TRANSITION' });
    }
    if (error.code === 'STATUS_UNCHANGED') {
      return res.status(409).json({ message: error.message, error: 'STATUS_UNCHANGED' });
    }
    if (error.code === 'ORDER_NOT_FOUND') {
      return res.status(404).json({ message: error.message, error: 'ORDER_NOT_FOUND' });
    }
    console.error('Order update error:', { message: error.message, stack: error.stack });
    res.status(500).json({
      message: 'Internal server error',
      requestId: req.requestId,
    });
  }
});


// POST /api/pharmacy/orders/:orderId/reveal-contact
// Doc 2 Â§3.3 / P-D3. Returns full contact for one order the pharmacy owns.
// Rate class `read` (30-60/min) is the anti-harvesting brake; the
// contact_harvesting detection rule backs it up at 30/hour.
router.post(
  '/orders/:orderId/reveal-contact',
  authenticatePharmacy,
  requireCapability('orders.contact.reveal', { tier: 'T0', rate: 'read' }),
  async (req, res, next) => {
    try {
      const order = await pharmacyOrdersService.fetchOrderById(
        req.user.pharmacyId,
        Number(req.params.orderId),
        ['orders.contact.reveal'], // always full for this path
      );
      if (!order) {
        return res.status(404).json({ error: 'NOT_FOUND', message: 'Order not found' });
      }

      const { ACTIONS } = require('../core/audit/catalogue');
      const { createAuditLog } = require('../utils/audit-logger');
      await createAuditLog({
        action: ACTIONS.ORDER_CONTACT_REVEALED,
        entityType: 'Order',
        entityId: order.id,
        pharmacyId: req.user.pharmacyId,
        details: { orderId: order.id, field: 'phone,email,address' },
      }).catch(() => {});

      try {
        const { evaluateInline } = require('../core/detection/evaluator');
        const alert = require('../domains/pharmacy/detection/alert.service');
        const findings = await evaluateInline(['contact_harvesting'], {
          pharmacyId: req.user.pharmacyId,
          actor: { id: req.user.userId, role: req.user.role, label: `user:${req.user.userId}` },
        });
        if (findings.length > 0) {
          await alert.deliver(findings, {
            pharmacyId: req.user.pharmacyId,
            actor: { id: req.user.userId, role: req.user.role, label: `user:${req.user.userId}` },
          });
        }
      } catch (_) { /* detection is best-effort */ }

      return res.json({
        orderId: order.id,
        phone: order.phone,
        email: order.email,
        address: order.address,
      });
    } catch (err) {
      if (err && err.status === 404) {
        return res.status(404).json({ error: 'NOT_FOUND', message: 'Order not found' });
      }
      next(err);
    }
  },
);

// GET /pharmacy/medications/catalog - NEW unified endpoint
router.get('/medications/catalog', authenticatePharmacy, requireCapability('inventory.view', { tier: 'T0', rate: 'read' }), async (req, res) => {
  try {
    const { error, value } = validateFetchMedications(req.query);
    if (error) {
      console.error('Validation error:', error.details.map(d => d.message).join(', '));
      return res.status(400).json({ 
        message: 'Invalid query parameters', 
        errors: error.details.map(d => d.message) 
      });
    }

    const result = await pharmacyMedicationsService.fetchMedicationCatalog(req.user.pharmacyId, {
      page: value.page,
      limit: value.limit,
      search: value.search,
      status: value.status, // 'all', 'stocked', 'not_stocked', 'low_stock', 'out_of_stock', 'expiring_soon'
      prescriptionRequired: value.prescriptionRequired,
    });

    res.status(200).json(result);
  } catch (error) {
    console.error('Pharmacy medication catalog error:', { message: error.message, stack: error.stack });
    res.status(500).json({
      message: 'Internal server error',
      requestId: req.requestId,
    });
  }
});

// GET /pharmacy/medications - Keep for backward compatibility
router.get('/medications', authenticatePharmacy, requireCapability('inventory.view', { tier: 'T0', rate: 'read' }), async (req, res) => {
  try {
    const { error, value } = validateFetchMedications(req.query);
    if (error) {
      console.error('Validation error:', error.details.map(d => d.message).join(', '));
      return res.status(400).json({ 
        message: 'Invalid query parameters', 
        errors: error.details.map(d => d.message) 
      });
    }

    // Use new catalog endpoint
    const result = await pharmacyMedicationsService.fetchMedicationCatalog(req.user.pharmacyId, {
      page: value.page,
      limit: value.limit,
      search: value.search,
      status: value.lowStock ? 'low_stock' : 
              value.outOfStock ? 'out_of_stock' : 
              value.expiringSoon ? 'expiring_soon' : 'stocked',
      prescriptionRequired: value.prescriptionRequired,
    });

    res.status(200).json(result);
  } catch (error) {
    console.error('Pharmacy medications error:', { message: error.message, stack: error.stack });
    res.status(500).json({
      message: 'Internal server error',
      requestId: req.requestId,
    });
  }
});


// POST /pharmacy/medications â€” receive stock or upsert an inventory line (P-10).
// The route carries inventory.receive (the primary effect). The handler also
// dispatches per-field: a price field needs inventory.price.edit, an
// inventory.edit-only field needs inventory.edit.
router.post('/medications', authenticatePharmacy,
  requireCapability('inventory.receive', { tier: 'T0', rate: 'stock_adjust' }),
  async (req, res) => {
    try {
      const { medicationId, stock, price, receivedDate, expiryDate, batchNumber } = req.body;
      const actor = {
        id: req.user.userId,
        pharmacyId: req.user.pharmacyId,
        role: req.user.role,
        type: 'pharmacy_user', capabilities: req.user.capabilities || [],
      };

      // Per-field checks. POST is the "receive" route, so the inventory.receive
      // middleware covers the main case, but a price field on a new line still
      // needs inventory.price.edit, and other fields need inventory.edit.
      if (price !== undefined && price !== null) {
        checkCapability(actor, 'inventory.price.edit');
      }
      if (batchNumber !== undefined || receivedDate !== undefined || expiryDate !== undefined) {
        checkCapability(actor, 'inventory.edit');
      }

      const { error } = validateAddMedication({ medicationId, stock, price, batchNumber });
      if (error) {
        return sendError(res, 400, 'VALIDATION_ERROR', error.message, { requestId: req.requestId });
      }

      const medication = await pharmacyMedicationsService.updateOrCreateMedication({
        pharmacyId: req.user.pharmacyId,
        medicationId: Number(medicationId),
        stock: Number(stock),
        price: parseFloat(Number(price).toFixed(2)),
        receivedDate,
        expiryDate,
        batchNumber,
        actor,
      });

      res.status(200).json({ message: 'Inventory updated successfully', medication });
    } catch (error) {
      if (error && error.code && error.status) {
        return sendError(res, error.status, error.code, error.message, {
          requestId: req.requestId, ...(error.details || {}),
        });
      }
      console.error('POST /medications error:', { message: error.message, stack: error.stack });
      return sendError(res, 500, 'SERVER_ERROR', null, { requestId: req.requestId });
    }
  }
);

// PATCH /pharmacy/medications/:medicationId â€” the per-field dispatch route.
// Route carries inventory.view (the lowest capability any authenticated caller
// has). The handler dispatches per field:
//   stock up    -> inventory.receive
//   stock down  -> inventory.adjust
//   price       -> inventory.price.edit
//   other fields-> inventory.edit
router.patch('/medications/:medicationId', authenticatePharmacy,
  requireCapability('inventory.view', { tier: 'T0', rate: 'write' }),
  async (req, res) => {
    try {
      const { medicationId } = req.params;
      const { stock, price, receivedDate, expiryDate, batchNumber } = req.body;
      const actor = {
        id: req.user.userId,
        pharmacyId: req.user.pharmacyId,
        role: req.user.role,
        type: 'pharmacy_user', capabilities: req.user.capabilities || [],
      };

      const { error } = validateUpdateMedication({ medicationId, stock, price, receivedDate, expiryDate, batchNumber });
      if (error) {
        return sendError(res, 400, 'VALIDATION_ERROR', error.message, { requestId: req.requestId });
      }

      // Determine the required capability for the stock field (if present).
      // The service handles the absolute-to-delta conversion; the route only
      // decides which capability the caller must have.
      if (stock !== undefined && stock !== null) {
        // "Up" means the absolute value would be greater than current â€” but the
        // route doesn't know the current value. Rather than a read here, we
        // require BOTH capabilities on PATCH: if the caller can't receive AND
        // can't adjust, deny. If they can do one, the service's delta computation
        // will reject the direction they can't do (with FORBIDDEN_CAPABILITY).
        // This is conservative but avoids a per-request read.
        const canReceive = actor.capabilities.includes('inventory.receive');
        const canAdjust = actor.capabilities.includes('inventory.adjust');
        if (!canReceive && !canAdjust) {
          return sendError(res, 403, 'FORBIDDEN_CAPABILITY',
            'You cannot adjust stock.', { requestId: req.requestId, capability: 'inventory.receive' });
        }
      }
      if (price !== undefined && price !== null) {
        checkCapability(actor, 'inventory.price.edit');
      }
      if (batchNumber !== undefined || receivedDate !== undefined || expiryDate !== undefined) {
        checkCapability(actor, 'inventory.edit');
      }

      const updatedMedication = await pharmacyMedicationsService.updateOrCreateMedication({
        pharmacyId: req.user.pharmacyId,
        medicationId: Number(medicationId),
        stock: stock !== undefined ? Number(stock) : undefined,
        price: price !== undefined ? parseFloat(Number(price).toFixed(2)) : undefined,
        receivedDate,
        expiryDate,
        batchNumber,
        actor,
      });

      res.status(200).json({ message: 'Inventory updated successfully', medication: updatedMedication });
    } catch (error) {
      if (error && error.code && error.status) {
        return sendError(res, error.status, error.code, error.message, {
          requestId: req.requestId, ...(error.details || {}),
        });
      }
      console.error('PATCH /medications error:', error);
      return sendError(res, 500, 'SERVER_ERROR', null, { requestId: req.requestId });
    }
  }
);

// DELETE /pharmacy/medications/:medicationId â€” archive, not delete (P-10).
// PHARMACIST may only archive zero-stock lines; MANAGER may archive with stock.
router.delete('/medications/:medicationId', authenticatePharmacy,
  authorizeRoles('MANAGER', 'PHARMACIST'),
  requireCapability('inventory.archive', { tier: 'T1', rate: 'write' }),
  async (req, res) => {
    try {
      const { medicationId } = req.params;
      const actor = {
        id: req.user.userId,
        pharmacyId: req.user.pharmacyId,
        role: req.user.role,
        type: 'pharmacy_user', capabilities: req.user.capabilities || [],
      };

      const { error } = validateDeleteMedication({ medicationId });
      if (error) {
        return sendError(res, 400, 'VALIDATION_ERROR', error.message, { requestId: req.requestId });
      }

      await pharmacyMedicationsService.archiveMedication({
        actor, pharmacyId: req.user.pharmacyId, medicationId: Number(medicationId),
      });
      res.status(200).json({ message: 'Medication archived' });
    } catch (error) {
      if (error && error.code && error.status) {
        return sendError(res, error.status, error.code, error.message, {
          requestId: req.requestId, ...(error.details || {}),
        });
      }
      console.error('DELETE /medications error:', error);
      return sendError(res, 500, 'SERVER_ERROR', null, { requestId: req.requestId });
    }
  }
);

// POST /pharmacy/medications/:medicationId/receive â€” explicit receive (P-10).
router.post('/medications/:medicationId/receive', authenticatePharmacy,
  requireCapability('inventory.receive', { tier: 'T0', rate: 'stock_adjust' }),
  async (req, res) => {
    try {
      const { medicationId } = req.params;
      const { quantity, batchNumber, expiryDate, note, price } = req.body;
      const actor = {
        id: req.user.userId, pharmacyId: req.user.pharmacyId,
        role: req.user.role, type: 'pharmacy_user', capabilities: req.user.capabilities || [],
      };
      if (price !== undefined && price !== null && price !== '') {
        checkCapability(actor, 'inventory.price.edit');
      }
      const result = await pharmacyMedicationsService.receiveStock({
        actor, pharmacyId: req.user.pharmacyId, medicationId: Number(medicationId),
        quantity: Number(quantity), batchNumber, expiryDate, note, price,
      });
      res.status(200).json({
        message: 'Stock received',
        adjustment: { id: result.adjustment.id, delta: result.adjustment.delta, stockAfter: result.stockAfter },
      });
    } catch (error) {
      if (error && error.code && error.status) {
        return sendError(res, error.status, error.code, error.message, {
          requestId: req.requestId, ...(error.details || {}),
        });
      }
      console.error('POST /medications/:id/receive error:', error);
      return sendError(res, 500, 'SERVER_ERROR', null, { requestId: req.requestId });
    }
  }
);

// POST /pharmacy/medications/:medicationId/adjust â€” explicit adjustment (P-10).
// Above the approval threshold returns APPROVAL_REQUIRED and creates a
// PENDING_APPROVAL row.
router.post('/medications/:medicationId/adjust', authenticatePharmacy,
  requireCapability('inventory.adjust', { tier: 'T1', rate: 'stock_adjust' }),
  async (req, res) => {
    try {
      const { medicationId } = req.params;
      const { delta, reasonCode, note } = req.body;
      const actor = {
        id: req.user.userId, pharmacyId: req.user.pharmacyId,
        role: req.user.role, type: 'pharmacy_user', capabilities: req.user.capabilities || [],
      };
      const result = await pharmacyMedicationsService.adjustStock({
        actor, pharmacyId: req.user.pharmacyId, medicationId: Number(medicationId),
        delta: Number(delta), reasonCode, note,
      });
      res.status(200).json({
        message: 'Stock adjusted',
        adjustment: { id: result.adjustment.id, delta: result.adjustment.delta, stockAfter: result.stockAfter },
      });
    } catch (error) {
      if (error && error.code && error.status) {
        return sendError(res, error.status, error.code, error.message, {
          requestId: req.requestId, ...(error.details || {}),
        });
      }
      console.error('POST /medications/:id/adjust error:', error);
      return sendError(res, 500, 'SERVER_ERROR', null, { requestId: req.requestId });
    }
  }
);

// POST /pharmacy/medications/:medicationId/approve-adjustment â€” manager
// confirms a PENDING_APPROVAL adjustment. T2 (a fresh PIN or device key).
router.post('/medications/:medicationId/approve-adjustment', authenticatePharmacy,
  requireCapability('inventory.adjust', { tier: 'T2', rate: 'team' }),
  requireStepUp('inventory.adjust'),
  async (req, res) => {
    try {
      const { adjustmentId } = req.body;
      const actor = {
        id: req.user.userId, pharmacyId: req.user.pharmacyId,
        role: req.user.role, type: 'pharmacy_user', capabilities: req.user.capabilities || [],
      };
      const result = await pharmacyMedicationsService.approveAdjustment({
        actor, pharmacyId: req.user.pharmacyId, adjustmentId: Number(adjustmentId),
      });
      res.status(200).json({
        message: 'Adjustment approved',
        adjustment: { id: result.adjustment.id, status: result.adjustment.status, stockAfter: result.stockAfter },
      });
    } catch (error) {
      if (error && error.code && error.status) {
        return sendError(res, error.status, error.code, error.message, {
          requestId: req.requestId, ...(error.details || {}),
        });
      }
      console.error('POST /medications/:id/approve-adjustment error:', error);
      return sendError(res, 500, 'SERVER_ERROR', null, { requestId: req.requestId });
    }
  }
);

// GET /pharmacy/users - Fetch pharmacy users (manager only)
router.get('/users', authenticatePharmacy, authorizeRoles('MANAGER'), requireCapability('team.view', { tier: 'T0', rate: 'read' }), async (req, res) => {
  try {
    // Validate input (no query params to validate)
    const { error } = validateFetchUsers({});
    if (error) {
      console.error('Validation error:', error.message);
      return res.status(400).json({ message: error.message });
    }

    const users = await pharmacyUsersService.fetchUsers(req.user.pharmacyId);
    res.status(200).json({ message: 'Users fetched', users });
  } catch (error) {
    console.error('Fetch users error:', { message: error.message, stack: error.stack });
    res.status(500).json({
      message: 'Internal server error',
      requestId: req.requestId,
    });
  }
});

// POST /pharmacy/notifications/register - Device registration for notifications (new schema)
router.post('/notifications/register', authenticatePharmacy, requireCapability('self.prefs', { tier: 'T0', rate: 'device' }), async (req, res) => {
  try {
    const { deviceToken } = req.body;

    // Validate input
    const { error } = validateRegisterDevice({ deviceToken });
    if (error) {
      console.error('Validation error:', error.message);
      return res.status(400).json({ message: error.message });
    }

    await pharmacyProfileService.registerDevice(req.user.pharmacyId, deviceToken);
    res.status(200).json({ message: 'Device registered for notifications' });
  } catch (error) {
    console.error('Device registration error:', { message: error.message, stack: error.stack });
    res.status(500).json({
      message: 'Internal server error',
      requestId: req.requestId,
    });
  }
});

// POST /pharmacy/push-tokens - Register this device for push (one row per device)
router.post('/push-tokens', authenticatePharmacy, requireCapability('self.prefs', { tier: 'T0', rate: 'device' }), async (req, res) => {
  try {
    const { error, value } = validateRegisterPushToken(req.body);
    if (error) {
      return res.status(400).json({ message: error.message });
    }
    const { userId, pharmacyId } = req.user;
    await pharmacyPushService.registerToken({ userId, pharmacyId, token: value.token, platform: value.platform });
    res.status(200).json({ message: 'Push token registered' });
  } catch (error) {
    // Never log the token itself.
    console.error('Push token register error:', { message: error.message });
    const statusCode = error.status === 400 ? 400 : 500;
    res.status(statusCode).json({
      message: statusCode === 500 ? 'Internal server error' : error.message,
      ...(statusCode === 500 && { requestId: req.requestId }),
    });
  }
});

// DELETE /pharmacy/push-tokens/:token - Unregister this device (call on logout; the token must be URL-encoded)
router.delete('/push-tokens/:token', authenticatePharmacy, requireCapability('self.prefs', { tier: 'T0', rate: 'device' }), async (req, res) => {
  try {
    const { error, value } = validatePushTokenParam({ token: req.params.token });
    if (error) {
      return res.status(400).json({ message: error.message });
    }
    const { userId, pharmacyId } = req.user;
    await pharmacyPushService.unregisterToken({ userId, pharmacyId, token: value.token });
    res.status(200).json({ message: 'Push token removed' });
  } catch (error) {
    console.error('Push token delete error:', { message: error.message });
    res.status(500).json({
      message: 'Internal server error',
      requestId: req.requestId,
    });
  }
});

// GET /pharmacy/profile - Get pharmacy profile details (new schema)
router.get('/profile', authenticatePharmacy, requireCapability('profile.view', { tier: 'T0', rate: 'read' }), async (req, res) => {
  try {
    const { userId, pharmacyId } = req.user;
    const { user, pharmacy } = await pharmacyProfileService.getProfile(userId, pharmacyId);
    res.status(200).json({
      message: 'Profile fetched successfully',
      user,
      pharmacy,
    });
  } catch (error) {
    console.error('Fetch profile error:', { message: error.message, stack: error.stack });
    const statusCode = error.status === 404 ? 404 : 500;
    res.status(statusCode).json({
      message: statusCode === 500 ? 'Internal server error' : error.message || 'Not found',
      ...(statusCode === 500 && { requestId: req.requestId }),
    });
  }
});

// PATCH /pharmacy/profile - Edit pharmacy profile (manager only, new schema)
// SEC-22: licenseNumber, latitude, longitude are identity-verified fields;
// the Doc 3 admin change-request queue owns them (not yet built). Strip them
// from the manager's input here and report back which fields were ignored
// so the client can show "needs admin approval" instead of silently dropping
// the user's change.
router.patch('/profile', authenticatePharmacy, authorizeRoles('MANAGER'), requireCapability('profile.edit.basic', { tier: 'T2', rate: 'write' }), async (req, res) => {
  try {
    const parsed = require('../utils/adminValidation').editProfileSchema.parse(req.body);
    // SEC-22: licenseNumber, latitude, longitude are stripped in a pure helper
    // so the policy is unit-testable without booting the router. See
    // profile-restrictions.js.
    const { sanitizedPharmacy, notApplied } = require('../domains/pharmacy/profile/profile-restrictions')
      .applyProfileRestrictions(parsed.pharmacy);
    const { user } = parsed;
    const { userId, pharmacyId } = req.user;
    const { updatedUser, updatedPharmacy } = await pharmacyProfileService.editProfile({ user, pharmacy: sanitizedPharmacy }, userId, pharmacyId);
    res.status(200).json({
      message: 'Profile updated successfully',
      ...(notApplied.length > 0 && { notApplied }),
      user: { id: updatedUser.id, name: updatedUser.name, email: updatedUser.email, role: updatedUser.role },
      pharmacy: {
        id: updatedPharmacy.id,
        name: updatedPharmacy.name,
        address: updatedPharmacy.address,
        lga: updatedPharmacy.lga,
        state: updatedPharmacy.state,
        ward: updatedPharmacy.ward,
        phone: updatedPharmacy.phone,
        licenseNumber: updatedPharmacy.licenseNumber,
        logoUrl: updatedPharmacy.logoUrl,
      },
    });
  } catch (error) {
    console.error('Edit profile error:', { message: error.message, stack: error.stack });
    if (error instanceof require('zod').ZodError) {
      return res.status(400).json({ message: 'Validation error', errors: error.errors });
    }
    const statusCode = error.status === 400 ? 400 : 500;
    res.status(statusCode).json({
      message: statusCode === 500 ? 'Internal server error' : error.message || 'Request failed',
      ...(statusCode === 500 && { requestId: req.requestId }),
    });
  }
});


// GET /pharmacy/operating-hours - Get operating hours
router.get('/operating-hours', authenticatePharmacy, requireCapability('hours.view', { tier: 'T0', rate: 'read' }), async (req, res) => {
  try {
    const operatingHours = await prisma.operatingHour.findMany({
      where: { pharmacyId: req.user.pharmacyId },
      orderBy: { dayOfWeek: 'asc' }
    });
    
    // Format times for frontend - extract UTC time portion
    const formatted = operatingHours.map(h => ({
      dayOfWeek: h.dayOfWeek,
      openTime: h.openTime 
        ? new Date(h.openTime).toISOString().slice(11, 16)
        : null,
      closeTime: h.closeTime 
        ? new Date(h.closeTime).toISOString().slice(11, 16)
        : null
    }));
    
    res.status(200).json({ operatingHours: formatted });
  } catch (error) {
    console.error('Fetch operating hours error:', error);
    res.status(500).json({
      message: 'Internal server error',
      requestId: req.requestId,
    });
  }
});

// POST /pharmacy/operating-hours - Set operating hours
router.post('/operating-hours', authenticatePharmacy, authorizeRoles('MANAGER'), requireCapability('hours.edit', { tier: 'T2', rate: 'write' }), async (req, res) => {
  try {
    const { hours } = req.body;
    
    if (!Array.isArray(hours) || hours.length === 0) {
      return res.status(400).json({ message: 'Invalid hours data' });
    }

    await prisma.$transaction(async (prisma) => {
      // Delete existing hours
      await prisma.operatingHour.deleteMany({
        where: { pharmacyId: req.user.pharmacyId }
      });

      // Only create entries for days that are open
      const openDays = hours.filter(h => !h.isClosed);
      
      if (openDays.length > 0) {
        await prisma.operatingHour.createMany({
          data: openDays.map(h => ({
            pharmacyId: req.user.pharmacyId,
            dayOfWeek: h.dayOfWeek,
            // Store times directly as time strings, avoiding Date conversion
            openTime: new Date(`1970-01-01T${h.openTime}:00Z`),
            closeTime: new Date(`1970-01-01T${h.closeTime}:00Z`),
          }))
        });
      }
    });

    // P-12 hook #8: hours changed, drop the cached open/closed state.
    try {
      require('../domains/pharmacy/profile/operating-hours').invalidate(req.user.pharmacyId);
    } catch (_) { /* best-effort */ }


    const updatedHours = await prisma.operatingHour.findMany({
      where: { pharmacyId: req.user.pharmacyId },
      orderBy: { dayOfWeek: 'asc' }
    });

    res.status(200).json({ 
      message: 'Operating hours updated successfully',
      operatingHours: updatedHours 
    });
  } catch (error) {
    console.error('Update operating hours error:', error);
    res.status(500).json({
      message: 'Internal server error',
      requestId: req.requestId,
    });
  }
});


// GET /pharmacy/analytics - Aggregated analytics for the mobile Analytics screen (G8)
router.get('/analytics', authenticatePharmacy, authorizeRoles('MANAGER'), requireCapability('analytics.view', { tier: 'T0', rate: 'read' }), async (req, res) => {
  try {
    const { from, to } = req.query;
    const data = await pharmacyAnalyticsService.getAnalytics(req.user.pharmacyId, { from, to });
    res.status(200).json({ message: 'Analytics fetched', ...data });
  } catch (error) {
    if (error.status === 400) {
      return res.status(400).json({ error: error.code || 'BAD_REQUEST', message: error.message });
    }
    console.error('Analytics error:', { message: error.message, stack: error.stack });
    res.status(500).json({
      error: 'SERVER_ERROR',
      message: 'Internal server error',
      requestId: req.requestId,
    });
  }
});

// GET /pharmacy/dashboard - Dashboard summary for pharmacy
router.get('/dashboard', authenticatePharmacy, requireCapability('dashboard.view', { tier: 'T0', rate: 'read' }), async (req, res) => {
  try {
    const data = await pharmacyDashboardService.getDashboardData(req.user.pharmacyId);

    res.status(200).json({ message: 'Dashboard data fetched', ...shape(req, 'dashboard', data) });
  } catch (error) {
    console.error('Dashboard error:', { message: error.message, stack: error.stack });
    res.status(500).json({
      message: 'Internal server error',
      requestId: req.requestId,
    });
  }
});

// GET /pharmacy/analytics/weekly - Weekly analytics
router.get('/analytics/weekly', authenticatePharmacy, authorizeRoles('MANAGER'), requireCapability('analytics.view', { tier: 'T0', rate: 'read' }), async (req, res) => {
  try {
    const data = await pharmacyDashboardService.getWeeklyAnalytics(req.user.pharmacyId);
    res.status(200).json({ message: 'Weekly analytics fetched', ...data });
  } catch (error) {
    console.error('Analytics error:', error.message);
    res.status(500).json({
      message: 'Internal server error',
      requestId: req.requestId,
    });
  }
});

// POST /pharmacy/sales â€” Record a new PoS sale (P-09).
// Server prices the sale; client `total` is an optional integrity check;
// Idempotency-Key (optional in shadow mode) makes retries safe.
router.post(
  '/sales',
  authenticatePharmacy,
  requireCapability('pos.sell', { tier: 'T0', rate: 'sale' }),
  async (req, res) => {
    try {
      const { items, total, paymentMethod } = req.body || {};
      if (!Array.isArray(items) || items.length === 0) {
        return sendError(res, 400, 'VALIDATION_ERROR', 'Sale items are required.', { requestId: req.requestId });
      }
      if (!paymentMethod) {
        return sendError(res, 400, 'VALIDATION_ERROR', 'Payment method is required.', { requestId: req.requestId });
      }
      const method = normalizePaymentMethod(paymentMethod);
      if (!method) {
        return sendError(res, 400, 'VALIDATION_ERROR', `Payment method must be one of: ${PAYMENT_METHODS.join(', ')}.`, { requestId: req.requestId });
      }
      const idempotencyKey = req.get('Idempotency-Key') || null;

      const actor = {
        id: req.user.userId,
        pharmacyId: req.user.pharmacyId,
        role: req.user.role,
        type: 'pharmacy_user', capabilities: req.user.capabilities || [],
      };

      const { sale, replayed } = await pharmacySalesService.recordSale({
        actor,
        pharmacyId: req.user.pharmacyId,
        payload: { items, total, paymentMethod: method },
        idempotencyKey,
      });

      if (replayed) res.set('Idempotent-Replay', 'true');

      // Legacy shape: { message, sale }. Additive: receiptNo, status, totalKobo.
      res.status(201).json({
        message: replayed ? 'Sale already recorded' : 'Sale recorded',
        sale: {
          id: sale.id,
          receiptNo: sale.receiptNo,
          status: sale.status,
          totalKobo: Number(sale.totalKobo),
          paymentMethod: sale.paymentMethod,
          createdAt: sale.createdAt,
          items: (sale.saleItems || []).map((i) => ({
            medicationId: i.medicationId,
            quantity: i.quantity,
            price: Number(i.unitPriceKobo) / 100,        // naira, legacy
            name: i.nameSnapshot,
          })),
        },
      });
    } catch (error) {
      if (error && error.code && error.status) {
        return sendError(res, error.status, error.code, error.message, {
          requestId: req.requestId,
          ...(error.details || {}),
        });
      }
      console.error('Record sale error:', error && error.stack);
      return sendError(res, 500, 'SERVER_ERROR', null, { requestId: req.requestId });
    }
  }
);

router.get('/sales', authenticatePharmacy,
  requireCapability('sales.view.own', { tier: 'T0', rate: 'read' }),
  async (req, res) => {
  try {
    const {
      date, startDate, endDate, paymentMethod, minAmount, maxAmount,
      page = 1, limit = 20
    } = req.query;

    // sales.view.all â†’ pharmacy-wide, with revenue stats.
    // sales.view.own â†’ cashierId = actor only, no revenue stats.
    const canSeeAll = can(actorFromRequest(req), 'sales.view.all');

    let where = { pharmacyId: req.user.pharmacyId };
    if (!canSeeAll) {
      where.cashierId = req.user.userId;
    }

    if (date) {
      const start = new Date(date + 'T00:00:00.000Z');
      const end = new Date(date + 'T23:59:59.999Z');
      where.createdAt = { gte: start, lte: end };
    } else if (startDate && endDate) {
      where.createdAt = {
        gte: new Date(startDate + 'T00:00:00.000Z'),
        lte: new Date(endDate + 'T23:59:59.999Z')
      };
    }

    if (paymentMethod) where.paymentMethod = paymentMethod;

    if (minAmount || maxAmount) {
      where.total = {};
      if (minAmount) where.total.gte = parseFloat(minAmount);
      if (maxAmount) where.total.lte = parseFloat(maxAmount);
    }

    const skip = (parseInt(page) - 1) * parseInt(limit);

    const [sales, total, allSales] = await Promise.all([
      prisma.sale.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip,
        take: parseInt(limit),
      }),
      prisma.sale.count({ where }),
      prisma.sale.findMany({
        where,
        select: canSeeAll
          ? { total: true, totalKobo: true, paymentMethod: true }
          : { paymentMethod: true },
      })
    ]);

    const stats = {
      ...(canSeeAll
        ? { totalRevenue: allSales.reduce((sum, s) => sum + (Number(s.totalKobo) || 0) / 100, 0) }
        : {}),
      cashSales: allSales.filter(s => s.paymentMethod === 'CASH').length,
      cardSales: allSales.filter(s => s.paymentMethod === 'CARD').length,
      transferSales: allSales.filter(s => s.paymentMethod === 'TRANSFER').length,
    };

    // BigInt columns cannot go through res.json(); send plain numbers.
    const serializeSale = (s) => ({
      ...s,
      totalKobo: s.totalKobo == null ? null : Number(s.totalKobo),
      discountKobo: s.discountKobo == null ? 0 : Number(s.discountKobo),
    });

    res.status(200).json({
      message: 'Sales fetched',
      sales: sales.map(serializeSale),
      pagination: {
        page: parseInt(page),
        limit: parseInt(limit),
        total,
        pages: Math.ceil(total / parseInt(limit))
      },
      stats
    });
  } catch (error) {
    console.error('Fetch sales error:', error.message);
    res.status(500).json({
      message: 'Internal server error',
      requestId: req.requestId,
    });
  }
});


// POST /pharmacy/sales/:id/void â€” Void a completed sale (P-09).
// STAFF / TECHNICIAN: own sale within voidWindowMinutes. PHARMACIST / MANAGER:
// any sale, any time. T1 step-up. Stock restored once per line.
router.post(
  '/sales/:id/void',
  authenticatePharmacy,
  requireCapability('pos.void', { tier: 'T1', rate: 'void' }),
  requireStepUp('pos.void'),
  async (req, res) => {
    try {
      const saleId = Number(req.params.id);
      if (!Number.isInteger(saleId) || saleId <= 0) {
        return sendError(res, 400, 'VALIDATION_ERROR', 'Invalid sale id.', { requestId: req.requestId });
      }
      const { reasonCode, note } = req.body || {};

      const actor = {
        id: req.user.userId,
        pharmacyId: req.user.pharmacyId,
        role: req.user.role,
        type: 'pharmacy_user', capabilities: req.user.capabilities || [],
      };

      const sale = await pharmacySalesService.voidSale({
        actor,
        pharmacyId: req.user.pharmacyId,
        saleId,
        reasonCode,
        note,
      });

      res.status(200).json({
        message: 'Sale voided',
        sale: {
          id: sale.id,
          receiptNo: sale.receiptNo,
          status: sale.status,
          voidedAt: sale.voidedAt,
          voidReason: sale.voidReason,
        },
      });
    } catch (error) {
      if (error && error.code && error.status) {
        return sendError(res, error.status, error.code, error.message, {
          requestId: req.requestId,
          ...(error.details || {}),
        });
      }
      console.error('Void sale error:', error && error.message);
      return sendError(res, 500, 'SERVER_ERROR', null, { requestId: req.requestId });
    }
  }
);


// POST /pharmacy/sales/:id/refund â€” Partial or full refund (P-09).
router.post(
  '/sales/:id/refund',
  authenticatePharmacy,
  requireCapability('pos.refund', { tier: 'T1', rate: 'void' }),
  requireStepUp('pos.refund'),
  async (req, res) => {
    try {
      const saleId = Number(req.params.id);
      if (!Number.isInteger(saleId) || saleId <= 0) {
        return sendError(res, 400, 'VALIDATION_ERROR', 'Invalid sale id.', { requestId: req.requestId });
      }
      const { lines, reasonCode, note } = req.body || {};
      const actor = {
        id: req.user.userId,
        pharmacyId: req.user.pharmacyId,
        role: req.user.role,
        type: 'pharmacy_user', capabilities: req.user.capabilities || [],
      };
      const result = await pharmacySalesService.refundSale({
        actor,
        pharmacyId: req.user.pharmacyId,
        saleId,
        lines,
        reasonCode,
        note,
      });
      res.status(200).json({
        message: 'Refund processed',
        refundTotalKobo: result.refundTotalKobo,
        full: result.isFull,
        original: {
          id: result.original.id,
          receiptNo: result.original.receiptNo,
          status: result.original.status,
        },
      });
    } catch (error) {
      if (error && error.code && error.status) {
        return sendError(res, error.status, error.code, error.message, { requestId: req.requestId, ...(error.details || {}) });
      }
      console.error('Refund error:', error && error.message);
      return sendError(res, 500, 'SERVER_ERROR', null, { requestId: req.requestId });
    }
  }
);

// GET /pharmacy/sales/lookup?receipt=NNN â€” 7-day receipt lookup (P-09).
router.get(
  '/sales/lookup',
  authenticatePharmacy,
  requireCapability('sales.lookup', { tier: 'T0', rate: 'read' }),
  async (req, res) => {
    try {
      const receiptNo = Number(req.query.receipt);
      if (!Number.isInteger(receiptNo) || receiptNo <= 0) {
        return sendError(res, 400, 'VALIDATION_ERROR', 'Invalid receipt.', { requestId: req.requestId });
      }
      const actor = {
        id: req.user.userId,
        pharmacyId: req.user.pharmacyId,
        role: req.user.role,
        type: 'pharmacy_user', capabilities: req.user.capabilities || [],
      };
      const sale = await pharmacySalesService.lookupSale({
        actor, pharmacyId: req.user.pharmacyId, receiptNo,
      });
      res.status(200).json({ sale });
    } catch (error) {
      if (error && error.code && error.status) {
        return sendError(res, error.status, error.code, error.message, { requestId: req.requestId });
      }
      console.error('Lookup error:', error && error.message);
      return sendError(res, 500, 'SERVER_ERROR', null, { requestId: req.requestId });
    }
  }
);

// POST /pharmacy/shifts/open and /close â€” POS shifts (P-09). SHADOW: sales
// without an open shift are allowed and flagged; this route does not block.
router.post(
  '/shifts/open',
  authenticatePharmacy,
  requireCapability('pos.shift', { tier: 'T0', rate: 'sale' }),
  async (req, res) => {
    try {
      const { openingCashKobo } = req.body || {};
      const actor = { id: req.user.userId, pharmacyId: req.user.pharmacyId, role: req.user.role, type: 'pharmacy_user', capabilities: req.user.capabilities || [] };
      const shift = await pharmacySalesService.openShift({ actor, pharmacyId: req.user.pharmacyId, openingCashKobo });
      res.status(201).json({ message: 'Shift opened', shift: { id: shift.id, openedAt: shift.openedAt } });
    } catch (error) {
      if (error && error.code && error.status) return sendError(res, error.status, error.code, error.message, { requestId: req.requestId });
      console.error('Open shift error:', error && error.message);
      return sendError(res, 500, 'SERVER_ERROR', null, { requestId: req.requestId });
    }
  }
);

// GET /pharmacy/shifts/current - the caller's open shift, or null (P-09 follow-up).
// Shadow mode: a user without a shift can still sell; this is display state.
router.get(
  '/shifts/current',
  authenticatePharmacy,
  requireCapability('pos.shift', { tier: 'T0', rate: 'sale' }),
  async (req, res) => {
    try {
      const actor = { id: req.user.userId, pharmacyId: req.user.pharmacyId, role: req.user.role, type: 'pharmacy_user', capabilities: req.user.capabilities || [] };
      const result = await pharmacySalesService.currentShift({ actor, pharmacyId: req.user.pharmacyId });
      res.status(200).json(result);
    } catch (error) {
      if (error && error.code && error.status) return sendError(res, error.status, error.code, error.message, { requestId: req.requestId });
      console.error('Current shift error:', error && error.message);
      return sendError(res, 500, 'SERVER_ERROR', null, { requestId: req.requestId });
    }
  }
);

router.post(
  '/shifts/close',
  authenticatePharmacy,
  requireCapability('pos.shift', { tier: 'T0', rate: 'sale' }),
  async (req, res) => {
    try {
      const { countedCashKobo } = req.body || {};
      const actor = { id: req.user.userId, pharmacyId: req.user.pharmacyId, role: req.user.role, type: 'pharmacy_user', capabilities: req.user.capabilities || [] };
      const shift = await pharmacySalesService.closeShift({ actor, pharmacyId: req.user.pharmacyId, countedCashKobo });
      res.status(200).json({
        message: 'Shift closed',
        shift: { id: shift.id, closedAt: shift.closedAt, expectedCashKobo: String(shift.expectedCashKobo), countedCashKobo: String(shift.countedCashKobo), differenceKobo: String(shift.differenceKobo) },
      });
    } catch (error) {
      if (error && error.code && error.status) return sendError(res, error.status, error.code, error.message, { requestId: req.requestId });
      console.error('Close shift error:', error && error.message);
      return sendError(res, 500, 'SERVER_ERROR', null, { requestId: req.requestId });
    }
  }
);


// New export endpoint
router.get(
  '/sales/export',
  authenticatePharmacy,
  authorizeRoles('MANAGER'),
  requireCapability('sales.export', { tier: 'T2', rate: 'export' }),
  requireStepUp('sales.export'),
  async (req, res) => {
    try {
      const { date, startDate, endDate, paymentMethod } = req.query;
      const { csv, rowCount, truncated, pharmacyId } = await pharmacySalesService.exportSalesCsv(
        req.user.pharmacyId,
        { date, startDate, endDate, paymentMethod }
      );
      if (truncated) res.set('X-Row-Limit-Reached', 'true');
      const stamp = new Date().toISOString().split('T')[0];
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader(
        'Content-Disposition',
        `attachment; filename=sales-export-${pharmacyId}-${stamp}-${rowCount}.csv`
      );
      res.status(200).send(csv);
    } catch (error) {
      console.error('Export sales error:', error.message);
      res.status(500).json({
        message: 'Internal server error',
        requestId: req.requestId,
      });
    }
  }
);


// POST /pharmacy/change-password - Removed: it wrote an 8+ char password over the PIN hash and locked users out of PIN login.
router.post('/change-password', publicRoute('tombstone: use PATCH /api/auth/change-password'), (req, res) => {
  res.status(410).json({ error: 'GONE', message: 'Use PATCH /api/auth/change-password with { currentPin, newPin }' });
});



// GET /pharmacy/settings - current settings (MANAGER). Returns defaults if no row yet.
router.get('/settings', authenticatePharmacy, requireCapability('team.view', { tier: 'T0', rate: 'read' }), async (req, res) => {
  try {
    const settings = await pharmacySettingsService.getSettings(req.user.pharmacyId);
    res.status(200).json({ settings });
  } catch (error) {
    console.error('Get settings error:', { message: error.message });
    res.status(500).json({ message: 'Internal server error', requestId: req.requestId });
  }
});

// PATCH /pharmacy/settings - update settings (MANAGER, T2). Emits SETTINGS_UPDATED.
router.patch('/settings', authenticatePharmacy, authorizeRoles('MANAGER'), requireCapability('settings.edit', { tier: 'T2', rate: 'team' }), async (req, res) => {
  try {
    const parsed = settingsPatchSchema.safeParse(req.body || {});
    if (!parsed.success) {
      return res.status(400).json({ error: 'VALIDATION_ERROR', message: 'Validation error', errors: parsed.error.errors });
    }
    const settings = await pharmacySettingsService.updateSettings(req.user.pharmacyId, parsed.data, req.user.userId);
    res.status(200).json({ message: 'Settings updated', settings });
  } catch (error) {
    console.error('Update settings error:', { message: error.message });
    const status = error.status && Number.isInteger(error.status) ? error.status : 500;
    res.status(status).json({ error: error.code || 'SERVER_ERROR', message: status >= 500 ? 'Internal server error' : error.message, requestId: req.requestId });
  }
});

// P-11: activity feed, drill-down, security overview, report-a-problem.
router.use('/activity', activityRouter);

module.exports = router;
