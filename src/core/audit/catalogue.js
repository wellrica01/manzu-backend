// src/core/audit/catalogue.js
// The action names that appear in AuditEvent.action, and the allow-list of
// fields that may appear in `before` / `after` for each action (Doc 1 S5.2).
//
// Rule: a field that is not in REDACT[action] is dropped by redact.js.
// The special-case blacklist in redact.js (pin, password, token, etc.) applies
// on top of this allow-list, so a wrong allow-list entry cannot leak a secret.
//
// Seeded from utils/audit-logger.js AUDIT_ACTIONS so existing call sites keep
// working unchanged. New names for FND-03 are the security.* family.

const ACTIONS = {
  // Order lifecycle (existing names preserved)
  ORDER_CREATED: 'ORDER_CREATED',
  ORDER_UPDATED: 'ORDER_UPDATED',
  ORDER_CANCELLED: 'ORDER_CANCELLED',
  ORDER_COMPLETED: 'ORDER_COMPLETED',

  // Payment (existing)
  PAYMENT_INITIATED: 'PAYMENT_INITIATED',
  PAYMENT_VERIFIED: 'PAYMENT_VERIFIED',
  PAYMENT_FAILED: 'PAYMENT_FAILED',

  // Refunds (existing)
  REFUND_REQUESTED: 'REFUND_REQUESTED',
  REFUND_APPROVED: 'REFUND_APPROVED',
  REFUND_REJECTED: 'REFUND_REJECTED',
  REFUND_COMPLETED: 'REFUND_COMPLETED',
  REFUND_FAILED: 'REFUND_FAILED',

  // Prescriptions (existing)
  PRESCRIPTION_UPLOADED: 'PRESCRIPTION_UPLOADED',
  PRESCRIPTION_VERIFIED: 'PRESCRIPTION_VERIFIED',
  PRESCRIPTION_REJECTED: 'PRESCRIPTION_REJECTED',
  PRESCRIPTION_EXPIRED: 'PRESCRIPTION_EXPIRED',

  // Stock (existing)
  STOCK_RESERVED: 'STOCK_RESERVED',
  STOCK_RELEASED: 'STOCK_RELEASED',
  STOCK_UPDATED: 'STOCK_UPDATED',

  // Pharmacy actions (existing)
  PHARMACY_ORDER_ACCEPTED: 'PHARMACY_ORDER_ACCEPTED',
  PHARMACY_ORDER_REJECTED: 'PHARMACY_ORDER_REJECTED',
  PHARMACY_ORDER_FULFILLED: 'PHARMACY_ORDER_FULFILLED',
  PHARMACY_ORDER_CANCELLED: 'PHARMACY_ORDER_CANCELLED',

  // Admin (existing)
  ADMIN_LOGIN: 'ADMIN_LOGIN',
  ADMIN_LOGOUT: 'ADMIN_LOGOUT',
  ADMIN_ACTION: 'ADMIN_ACTION',

  // Payouts (existing, from core/logger twin)
  PAYOUT_INITIATED: 'PAYOUT_INITIATED',
  PAYOUT_COMPLETED: 'PAYOUT_COMPLETED',
  PAYOUT_FAILED: 'PAYOUT_FAILED',
  PAYOUT_RETRIED: 'PAYOUT_RETRIED',

  // Banking (existing, from core/logger twin)
  BANKING_SETUP: 'BANKING_SETUP',
  BANKING_UPDATED: 'BANKING_UPDATED',
  BANKING_VERIFIED: 'BANKING_VERIFIED',
  BANKING_VERIFICATION_FAILED: 'BANKING_VERIFICATION_FAILED',

  // New: authentication and session (FND-05, FND-07, FND-08)
  AUTH_LOGIN: 'auth.login',
  AUTH_LOGIN_FAILED: 'auth.login.failed',
  AUTH_LOGOUT: 'auth.logout',
  AUTH_TOKEN_REFRESHED: 'auth.token.refreshed',
  AUTH_SESSION_REVOKED: 'auth.session.revoked',
  AUTH_PIN_CHANGED: 'auth.pin.changed',
  AUTH_ROLE_CHANGED: 'auth.role.changed',
  AUTH_USER_SUSPENDED: 'auth.user.suspended',
  AUTH_USER_REMOVED: 'auth.user.removed',
  AUTH_INVITE_SENT: 'auth.invite.sent',
  AUTH_INVITE_ACCEPTED: 'auth.invite.accepted',
  AUTH_USER_REACTIVATED: 'auth.user.reactivated',
  AUTH_PIN_RESET: 'auth.pin.reset',
  SETTINGS_UPDATED: 'settings.updated',

  // New: devices (P-13c)
  DEVICE_APPROVED: 'device.approved',
  DEVICE_DENIED: 'device.denied',
  DEVICE_REVOKED: 'device.revoked',

  // New: POS (P-09)
  POS_SALE_CREATED: 'pos.sale.created',
  POS_TOTAL_MISMATCH: 'pos.total.mismatch',
  POS_NO_IDEMPOTENCY_KEY: 'pos.no_idempotency_key',
  POS_SALE_VOIDED: 'pos.sale.voided',
  POS_SALE_REFUNDED: 'pos.sale.refunded',

  // New: inventory (P-10)
  INVENTORY_RECEIVED: 'inventory.received',
  INVENTORY_ADJUSTED: 'inventory.adjusted',
  INVENTORY_ADJUSTMENT_APPROVED: 'inventory.adjustment.approved',
  INVENTORY_PRICE_CHANGED: 'inventory.price.changed',
  INVENTORY_ARCHIVED: 'inventory.archived',

  // New: post-commit notifications (P-13c-c). Best-effort; never fail-closed.
  ALERT_DELIVERY_FAILED: 'alert.delivery.failed',

  // New: step-up (FND-08)
  STEP_UP_GRANTED: 'stepup.granted',
  STEP_UP_DENIED: 'security.stepup.denied',

  // New: capabilities and roles (FND-04, Doc 2, Doc 3)
  CAPABILITY_DENIED: 'security.capability.denied',
  FLAG_CHANGED: 'flag.changed',

  // New: bank destination lifecycle (P-08, Doc 2 S6.1)
  BANK_CHANGE_REQUESTED: 'BANK_CHANGE_REQUESTED',
  BANK_CHANGE_CANCELLED: 'BANK_CHANGE_CANCELLED',
  BANK_CHANGE_ACTIVATED: 'BANK_CHANGE_ACTIVATED',
  BANK_CHANGE_AUTO_PROMOTED_SETUP: 'BANK_CHANGE_AUTO_PROMOTED_SETUP',
  PAYOUT_HELD: 'PAYOUT_HELD',

  // New: security events (kind = 'security')
  RATE_LIMITED: 'security.rate_limited',
  SUSPICIOUS_TOKEN_REUSE: 'security.refresh_token.reused',

  // New: staff report-a-problem (P-11)
  SECURITY_REPORTED: 'security.reported',

  // New: contact reveal (Doc 2 §3.3, P-D3). Logged, rate-limited.
  ORDER_CONTACT_REVEALED: 'order.contact.revealed',

  // New: admin identity and grants (Doc 3 A-01). Written by the CLI bootstrap, fail-closed.
  ADMIN_CREATED: 'admin.created',
  ADMIN_ROLE_GRANTED: 'admin.role.granted',
  ADMIN_PASSWORD_CHANGED: 'admin.password.changed',
  ADMIN_MFA_ENROLLED: 'admin.mfa.enrolled',
  ADMIN_ACTIVATED: 'admin.activated',
  ADMIN_MFA_RESET: 'auth.mfa.reset',
  ADMIN_INVITATION_REISSUED: 'admin.invitation.reissued',
  ADMIN_ENROLMENT_LINK_ISSUED: 'admin.enrolment_link.issued',
  ADMIN_RECOVERY_CODE_USED: 'admin.recovery_code.used',
  ADMIN_RECOVERY_CODES_REGENERATED: 'admin.recovery_codes.regenerated',

  // New: detection findings (P-12). Values carry the 'security.' prefix so
  // categoryOf() routes them to the Security filter without touching
  // CATEGORY_PREFIXES in pharmacy-activity.service.js.
  DETECTION_BRUTE_FORCE:          'security.detection.brute_force',
  DETECTION_CREDENTIAL_STUFFING:  'security.detection.credential_stuffing',
  DETECTION_NEW_DEVICE:           'security.detection.new_device',
  DETECTION_REFRESH_REUSE:        'security.detection.refresh_reuse',
  DETECTION_OFF_HOURS:            'security.detection.off_hours',
  DETECTION_VOID_DISCOUNT_ABUSE:  'security.detection.void_discount_abuse',
  DETECTION_STOCK_SHRINKAGE:      'security.detection.stock_shrinkage',
  DETECTION_PRICE_MANIPULATION:   'security.detection.price_manipulation',
  DETECTION_BULK_CANCELLATION:    'security.detection.bulk_cancellation',
  DETECTION_PRIVILEGE_PROBING:    'security.detection.privilege_probing',
  DETECTION_SALE_INTEGRITY:       'security.detection.sale_integrity',
  DETECTION_MONEY_SENSITIVE:      'security.detection.money_sensitive',
  DETECTION_DORMANT_WAKEUP:       'security.detection.dormant_wakeup',
  DETECTION_PAYOUT_RISK:          'security.detection.payout_risk',
  DETECTION_CONTACT_HARVESTING:   'security.detection.contact_harvesting',
};

// Allow-list per action. Fields listed here are copied into before/after.
// Everything else is dropped.
const REDACT = {
  // Order actions: keep amounts and statuses, never customer contact.
  ORDER_CREATED:     { after:  ['status', 'pharmacyId', 'totalPrice', 'itemCount'] },
  ORDER_UPDATED:     { before: ['status'], after: ['status'] },
  ORDER_CANCELLED:   { before: ['status'], after: ['status', 'reason'] },
  ORDER_COMPLETED:   { before: ['status'], after: ['status'] },

  // Payments: amounts and statuses only, never card/phone/email.
  PAYMENT_INITIATED: { after:  ['status', 'amount', 'reference'] },
  PAYMENT_VERIFIED:  { before: ['status'], after: ['status', 'amount'] },
  PAYMENT_FAILED:    { after:  ['status', 'errorCode'] },

  // Refunds: amount and status, never the destination account.
  REFUND_REQUESTED:  { after:  ['status', 'amount', 'orderId'] },
  REFUND_APPROVED:   { before: ['status'], after: ['status'] },
  REFUND_REJECTED:   { before: ['status'], after: ['status', 'reason'] },
  REFUND_COMPLETED:  { before: ['status'], after: ['status', 'amount'] },
  REFUND_FAILED:     { after:  ['status', 'errorCode'] },

  // Prescriptions: status and IDs, never the image or customer contact.
  PRESCRIPTION_UPLOADED: { after:  ['status', 'orderId'] },
  PRESCRIPTION_VERIFIED: { before: ['status'], after: ['status'] },
  PRESCRIPTION_REJECTED: { before: ['status'], after: ['status', 'reason'] },
  PRESCRIPTION_EXPIRED:  { after:  ['status'] },

  // Stock: numbers and statuses only.
  STOCK_RESERVED:    { after:  ['quantity', 'medicationId', 'orderId'] },
  STOCK_RELEASED:    { after:  ['quantity', 'medicationId', 'orderId'] },
  STOCK_UPDATED:     { before: ['quantity'], after: ['quantity'] },

  // Pharmacy order lifecycle.
  PHARMACY_ORDER_ACCEPTED:  { before: ['status'], after: ['status'] },
  PHARMACY_ORDER_REJECTED:  { before: ['status'], after: ['status', 'reason'] },
  PHARMACY_ORDER_FULFILLED: { before: ['status'], after: ['status'] },
  PHARMACY_ORDER_CANCELLED: { before: ['status'], after: ['status', 'reason'] },

  // Admin: role and status only.
  ADMIN_LOGIN:   { after:  ['ip', 'userAgent', 'method'] },
  ADMIN_LOGOUT:  { after:  [] },
  ADMIN_ACTION:  { before: [], after: ['targetType', 'targetId'] },

  // Payout: amount and status, never the bank account.
  PAYOUT_INITIATED: { after:  ['status', 'amount', 'pharmacyId'] },
  PAYOUT_COMPLETED: { before: ['status'], after: ['status', 'amount'] },
  PAYOUT_FAILED:    { after:  ['status', 'errorCode'] },
  PAYOUT_RETRIED:   { after:  ['status', 'retryCount'] },

  // Banking: last4 only, ever. The SQL column accountNumber is never read.
  BANKING_SETUP:               { after:  ['bankCode', 'accountName', 'accountNumberLast4'] },
  BANKING_UPDATED:             { before: ['accountNumberLast4'], after: ['bankCode', 'accountName', 'accountNumberLast4'] },
  BANKING_VERIFIED:            { before: ['accountNumberLast4'], after: ['accountNumberLast4', 'verified'] },
  BANKING_VERIFICATION_FAILED: { after:  ['accountNumberLast4', 'errorCode'] },

  // Bank-change lifecycle (P-08). last4 only, never the full number.
  BANK_CHANGE_REQUESTED: {
    after: ['changeId', 'kind', 'status', 'newAccountLast4', 'newBankName', 'nameMatch', 'holdUntil'],
  },
  BANK_CHANGE_CANCELLED: {
    after: ['changeId', 'reason'],
  },
  BANK_CHANGE_ACTIVATED: {
    after: ['changeId', 'newAccountLast4', 'newBankName', 'clearedById', 'reason'],
  },
  BANK_CHANGE_AUTO_PROMOTED_SETUP: {
    after: ['changeId', 'reason'],
  },
  // PAYOUT_HELD is best-effort and never fail-closed (see below); its payload
  // is intentionally limited so a stuck payout is visible without naming the
  // customer or the amount in a feed row.
  PAYOUT_HELD: {
    after: ['pharmacyId', 'reason'],
  },

  // Auth and session.
  AUTH_LOGIN:            { after:  ['ip', 'userAgent', 'deviceId'] },
  AUTH_LOGIN_FAILED:     { after:  ['ip', 'userAgent', 'reason', 'accountKey', 'ipHash'] },
  AUTH_LOGOUT:           { after:  [] },
  AUTH_TOKEN_REFRESHED:  { after:  ['ip', 'deviceId'] },
  AUTH_SESSION_REVOKED:  { after:  ['reason'] },
  AUTH_PIN_CHANGED:      { after:  ['ip'] },
  AUTH_ROLE_CHANGED:     { before: ['role'], after: ['role', 'changedById'] },
  AUTH_USER_SUSPENDED:   { before: ['status'], after: ['status', 'suspendedById', 'reason'] },
  AUTH_USER_REMOVED:     { before: ['status'], after: ['removedLabel'] },
  AUTH_INVITE_SENT:      { after:  ['role', 'invitedById'] },
  AUTH_INVITE_ACCEPTED:  { after:  ['ip', 'deviceId'] },
  AUTH_USER_REACTIVATED: { before: ['status'], after: ['status'] },
  AUTH_PIN_RESET:        { after:  ['pinChangedById'] },
  SETTINGS_UPDATED:      { before: ['value'], after: ['value'] },

  // Devices: the device id, owning user, and actor. Never publicKey.
  DEVICE_APPROVED: { after: ['deviceId', 'userId', 'approvedById'] },
  DEVICE_DENIED:   { after: ['deviceId', 'userId', 'deniedById'] },
  DEVICE_REVOKED:  { after: ['deviceId', 'revokedById', 'self'] },

  POS_SALE_CREATED:       { after: ['receiptNo', 'totalKobo', 'lineCount', 'cashierId'] },
  
  // expected/received are naira; totalKobo elsewhere is kobo.
  POS_TOTAL_MISMATCH:     { after: ['medicationIds', 'expected', 'received'] },
  POS_NO_IDEMPOTENCY_KEY: { after: ['cashierId'] },
  POS_SALE_VOIDED: { after: ['receiptNo', 'reasonCode', 'note', 'voidedById', 'lineCount'] },
  POS_SALE_REFUNDED: { after: ['receiptNo', 'amountKobo', 'reasonCode', 'note', 'refundedById', 'full'] },


  INVENTORY_ADJUSTED:            { after: ['medicationId', 'before', 'after', 'delta', 'reasonCode', 'note'] },
  INVENTORY_ADJUSTMENT_APPROVED: { after: ['adjustmentId', 'medicationId', 'approvedById'] },
  INVENTORY_PRICE_CHANGED:       { after: ['medicationId', 'oldPrice', 'newPrice', 'reason'] },
  INVENTORY_ARCHIVED:            { after: ['medicationId', 'archivedById', 'stockAtArchive'] },
  INVENTORY_RECEIVED: {
    after: ['medicationId', 'quantity', 'batchNumber', 'adjustmentId'],
  },

  
  // Post-commit notification failures. No tokens, no message body, no PII.
  ALERT_DELIVERY_FAILED: { after: ['channel', 'failedFor', 'reason'] },

  // Step-up.
  STEP_UP_GRANTED:  { after: ['scope', 'tier'] },

  // Admin identity (Doc 3 A-01). Never a password or hash.
  ADMIN_CREATED:      { after: ['email', 'role', 'state', 'via'] },
  ADMIN_ROLE_GRANTED: { after: ['role', 'via'] },
  ADMIN_PASSWORD_CHANGED: { after: ['via', 'revokedSessions'] },
  ADMIN_MFA_ENROLLED: { after: ['method', 'recoveryCodeCount'] },
  ADMIN_ACTIVATED: { after: ['via', 'roles'] },
  ADMIN_MFA_RESET: { after: ['via', 'hadMfa', 'expiresAt'] },
  ADMIN_INVITATION_REISSUED: { after: ['via', 'expiresAt'] },
  ADMIN_ENROLMENT_LINK_ISSUED: { after: ['via', 'expiresAt'] },
  ADMIN_RECOVERY_CODE_USED: { after: ['remaining'] },
  ADMIN_RECOVERY_CODES_REGENERATED: { after: ['count'] },
  STEP_UP_DENIED:   { after: ['scope', 'tier', 'reason'] },

  // Capability and flags.
  CAPABILITY_DENIED: { after: ['capability', 'mode', 'count'] },
  FLAG_CHANGED:      { before: ['value'], after: ['value'] },

  // Security events.
  RATE_LIMITED:            { after: ['class', 'key_hash'] },
  SUSPICIOUS_TOKEN_REUSE:  { after: ['familyIdHash'] },

  SECURITY_REPORTED: { after: ['targetEventId', 'note'] },

  // Contact reveal: which order, never the number or the body.
  ORDER_CONTACT_REVEALED: { after: ['orderId', 'field'] },

  // Detection findings: the rule id and a short summary. Detail is a small
  // flat object of counts — no PII, no tokens, no account numbers. The
  // redact.js blacklist still applies on top.
  DETECTION_BRUTE_FORCE:          { after: ['ruleId', 'count', 'level'] },
  DETECTION_CREDENTIAL_STUFFING:  { after: ['ruleId', 'accounts'] },
  DETECTION_NEW_DEVICE:           { after: ['ruleId', 'deviceId'] },
  DETECTION_REFRESH_REUSE:        { after: ['ruleId'] },
  DETECTION_OFF_HOURS:            { after: ['ruleId', 'blocked'] },
  DETECTION_VOID_DISCOUNT_ABUSE:  { after: ['ruleId', 'voidRate', 'voids', 'sample', 'worst'] },
  DETECTION_STOCK_SHRINKAGE:      { after: ['ruleId', 'delta', 'threshold', 'userId', 'units'] },
  DETECTION_PRICE_MANIPULATION:   { after: ['ruleId', 'medicationId', 'pct'] },
  DETECTION_BULK_CANCELLATION:    { after: ['ruleId', 'count'] },
  DETECTION_PRIVILEGE_PROBING:    { after: ['ruleId', 'count', 'level', 'revoke'] },
  DETECTION_SALE_INTEGRITY:       { after: ['ruleId', 'medicationCount'] },
  DETECTION_MONEY_SENSITIVE:      { after: ['ruleId', 'action'] },
  DETECTION_DORMANT_WAKEUP:       { after: ['ruleId', 'inactiveDays'] },
  DETECTION_PAYOUT_RISK:          { after: ['ruleId', 'bankChangeInReview'] },
  DETECTION_CONTACT_HARVESTING:   { after: ['ruleId', 'count'] },
};

// Actions that must be recorded in the SAME transaction as the change
// (Doc 1 S5.2, "fail-closed"). If the audit write fails, the change rolls back.
// Everything not in this set uses best-effort.
const FAIL_CLOSED = new Set([
  'PAYMENT_INITIATED', 'PAYMENT_VERIFIED', 'PAYMENT_FAILED',
  'REFUND_REQUESTED', 'REFUND_APPROVED', 'REFUND_REJECTED', 'REFUND_COMPLETED', 'REFUND_FAILED',
  'BANKING_SETUP', 'BANKING_UPDATED', 'BANKING_VERIFIED', 'BANKING_VERIFICATION_FAILED',
  'PAYOUT_INITIATED', 'PAYOUT_COMPLETED', 'PAYOUT_FAILED', 'PAYOUT_RETRIED',
  'AUTH_LOGIN', 'AUTH_LOGIN_FAILED', 'AUTH_LOGOUT', 'AUTH_TOKEN_REFRESHED',
  'AUTH_SESSION_REVOKED', 'AUTH_PIN_CHANGED',
  'AUTH_ROLE_CHANGED', 'AUTH_USER_SUSPENDED', 'AUTH_USER_REMOVED',
  'AUTH_INVITE_SENT', 'AUTH_INVITE_ACCEPTED', 'AUTH_USER_REACTIVATED', 'AUTH_PIN_RESET', 'SETTINGS_UPDATED',
  'STEP_UP_GRANTED', 'STEP_UP_DENIED',
  'ADMIN_LOGIN', 'ADMIN_LOGOUT', 'ADMIN_ACTION', 'ADMIN_CREATED', 'ADMIN_ROLE_GRANTED', 'ADMIN_PASSWORD_CHANGED',
  'ADMIN_ACTIVATED', 'ADMIN_MFA_RESET', 'ADMIN_INVITATION_REISSUED', 'ADMIN_ENROLMENT_LINK_ISSUED',
  'ADMIN_MFA_ENROLLED', 'ADMIN_RECOVERY_CODE_USED', 'ADMIN_RECOVERY_CODES_REGENERATED',
  'PRESCRIPTION_VERIFIED', 'PRESCRIPTION_REJECTED',
  'CAPABILITY_DENIED', 'FLAG_CHANGED',
  'DEVICE_APPROVED', 'DEVICE_DENIED', 'DEVICE_REVOKED',
  'BANK_CHANGE_REQUESTED', 'BANK_CHANGE_CANCELLED', 'BANK_CHANGE_ACTIVATED', 'BANK_CHANGE_AUTO_PROMOTED_SETUP',
]);

// FAIL_CLOSED holds action NAMES, but audit.record passes the action VALUE
// ('stepup.granted'). Resolve the name from the value so dotted actions match too.
const NAME_BY_VALUE = Object.fromEntries(Object.entries(ACTIONS).map(([name, value]) => [value, name]));

function isFailClosed(action) {
  return FAIL_CLOSED.has(action) || FAIL_CLOSED.has(NAME_BY_VALUE[action]);
}

module.exports = { ACTIONS, REDACT, FAIL_CLOSED, isFailClosed };