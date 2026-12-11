// src/domains/pharmacy/activity/pharmacy-activity.service.js
// P-11 activity feed. Reads AuditEvent only; never writes except reportEvent.
// Doc 2 §7.1. Cursor pagination on (occurredAt, id); capability-scoped actor
// filter; server-built one-line summaries so the app needs no per-event code.

const prisma = require('../../../core/database/prisma');
const { ACTIONS } = require('../../../core/audit/catalogue');
const { roleHasCapability } = require('../../../core/authz/capabilities');

const DEFAULT_LIMIT = 30;
const MAX_LIMIT = 50;

// src/domains/pharmacy/activity/pharmacy-activity.service.js (top section)
// Category derivation — from action prefix, not a stored column.
// Explicit prefix lists, not regexes: the filter needs literal startsWith
// values for Prisma's `where`, and a regex alternation only yields the first
// literal anyway.
const CATEGORY_PREFIXES = [
  { cat: 'money',     prefixes: ['pos.', 'BANK_', 'PAYOUT_'] },
  { cat: 'inventory', prefixes: ['inventory.', 'STOCK_'] },
  { cat: 'team',      prefixes: ['auth.invite', 'auth.role', 'auth.user'] },
  { cat: 'access',    prefixes: ['auth.login', 'auth.logout', 'auth.token', 'auth.session', 'auth.pin', 'device.', 'ADMIN_', 'stepup.'] },
  { cat: 'orders',    prefixes: ['ORDER_', 'PHARMACY_ORDER_', 'PAYMENT_', 'REFUND_', 'PRESCRIPTION_'] },
  { cat: 'security',  prefixes: ['security.', 'alert.'] },
  { cat: 'settings',  prefixes: ['settings.', 'flag.'] },
];

function categoryOf(action) {
  for (const { cat, prefixes } of CATEGORY_PREFIXES) {
    for (const p of prefixes) {
      if (action.startsWith(p)) return cat;
    }
  }
  return 'other';
}

// For buildWhere: expand a category to its prefix list.
function prefixesForCategory(category) {
  return CATEGORY_PREFIXES.filter((c) => c.cat === category).flatMap((c) => c.prefixes);
}

// ---------------------------------------------------------------------------
// ACTION_META — one row per ACTIONS entry. `sev` here is the *default*; the
// row's own AuditEvent.severity wins at read time (catalogue writes it).
// `s` builds the one-line summary from the (already redacted) `after` object.
// Missing entries throw at require time (see bottom of file).
// ---------------------------------------------------------------------------
const fmtNaira = (kobo) => `\u20a6${(Number(kobo || 0) / 100).toFixed(2)}`;
const fmtShort = (v) => (v == null ? '—' : String(v));
// Join the parts that exist; a field the event never recorded is left out, not shown as '—'.
const has = (v) => v != null && v !== '';
const joinParts = (...parts) => parts.filter(Boolean).join(' · ');
const medLabel = (a) => (has(a.medicationId) ? `med ${a.medicationId}` : '');

const ACTION_META = {
  // Order lifecycle
  ORDER_CREATED:     { sev: 'info',    s: (a) => `Order created · ${fmtShort(a.status)} · ${fmtNaira(a.totalPrice ? a.totalPrice * 100 : 0)}` },
  ORDER_UPDATED:     { sev: 'info',    s: (a) => `Order ${a.status ?? 'updated'}` },
  ORDER_CANCELLED:   { sev: 'warning', s: (a) => `Order cancelled${a.reason ? ` · ${a.reason}` : ''}` },
  ORDER_COMPLETED:   { sev: 'info',    s: (a) => `Order completed · ${fmtShort(a.status)}` },

  // Payments
  PAYMENT_INITIATED: { sev: 'info',    s: (a) => `Payment initiated · ${fmtNaira(a.amount)}` },
  PAYMENT_VERIFIED:  { sev: 'info',    s: (a) => `Payment verified · ${fmtNaira(a.amount)}` },
  PAYMENT_FAILED:    { sev: 'warning', s: (a) => `Payment failed${a.errorCode ? ` · ${a.errorCode}` : ''}` },

  // Refunds
  REFUND_REQUESTED:  { sev: 'info',    s: (a) => `Refund requested · ${fmtNaira(a.amount)}` },
  REFUND_APPROVED:   { sev: 'info',    s: (a) => `Refund approved · ${fmtShort(a.status)}` },
  REFUND_REJECTED:   { sev: 'warning', s: (a) => `Refund rejected${a.reason ? ` · ${a.reason}` : ''}` },
  REFUND_COMPLETED:  { sev: 'info',    s: (a) => `Refund completed · ${fmtNaira(a.amount)}` },
  REFUND_FAILED:     { sev: 'warning', s: (a) => `Refund failed${a.errorCode ? ` · ${a.errorCode}` : ''}` },

  // Prescriptions
  PRESCRIPTION_UPLOADED: { sev: 'info',    s: (a) => `Prescription uploaded · order ${fmtShort(a.orderId)}` },
  PRESCRIPTION_VERIFIED: { sev: 'info',    s: () => 'Prescription verified' },
  PRESCRIPTION_REJECTED: { sev: 'warning', s: (a) => `Prescription rejected${a.reason ? ` · ${a.reason}` : ''}` },
  PRESCRIPTION_EXPIRED:  { sev: 'warning', s: () => 'Prescription expired' },

  // Stock
  STOCK_RESERVED:    { sev: 'info', s: (a) => `Stock reserved · ${fmtShort(a.quantity)} × ${fmtShort(a.medicationId)}` },
  STOCK_RELEASED:    { sev: 'info', s: (a) => `Stock released · ${fmtShort(a.quantity)} × ${fmtShort(a.medicationId)}` },
  STOCK_UPDATED:     { sev: 'info', s: (a) => `Stock ${fmtShort(a.before)} → ${fmtShort(a.after)}` },

  // Pharmacy order lifecycle
  PHARMACY_ORDER_ACCEPTED:  { sev: 'info',    s: () => 'Order accepted' },
  PHARMACY_ORDER_REJECTED:  { sev: 'warning', s: (a) => `Order rejected${a.reason ? ` · ${a.reason}` : ''}` },
  PHARMACY_ORDER_FULFILLED: { sev: 'info',    s: () => 'Order fulfilled' },
  PHARMACY_ORDER_CANCELLED: { sev: 'warning', s: (a) => `Order cancelled by pharmacy${a.reason ? ` · ${a.reason}` : ''}` },

  // Admin
  ADMIN_LOGIN:   { sev: 'info', s: () => 'Admin signed in' },
  ADMIN_LOGOUT:  { sev: 'info', s: () => 'Admin signed out' },
  ADMIN_ACTION:  { sev: 'info', s: (a) => `Admin action · ${fmtShort(a.targetType)} ${fmtShort(a.targetId)}` },

  // Payouts
  PAYOUT_INITIATED: { sev: 'info',    s: (a) => `Payout initiated · ${fmtNaira(a.amount)}` },
  PAYOUT_COMPLETED: { sev: 'info',    s: (a) => `Payout completed · ${fmtNaira(a.amount)}` },
  PAYOUT_FAILED:    { sev: 'warning', s: (a) => `Payout failed${a.errorCode ? ` · ${a.errorCode}` : ''}` },
  PAYOUT_RETRIED:   { sev: 'info',    s: (a) => `Payout retried · attempt ${fmtShort(a.retryCount)}` },

  // Banking
  BANKING_SETUP:               { sev: 'info',     s: (a) => `Bank account set up · ••${fmtShort(a.accountNumberLast4)}` },
  BANKING_UPDATED:             { sev: 'info',     s: (a) => `Bank account updated · ••${fmtShort(a.accountNumberLast4)}` },
  BANKING_VERIFIED:            { sev: 'info',     s: (a) => `Bank account verified · ••${fmtShort(a.accountNumberLast4)}` },
  BANKING_VERIFICATION_FAILED: { sev: 'warning',  s: (a) => `Bank verification failed · ••${fmtShort(a.accountNumberLast4)}` },

  // Auth and session
  AUTH_LOGIN:            { sev: 'info',    s: () => 'Signed in' },
  AUTH_LOGIN_FAILED:     { sev: 'warning', s: (a) => `Failed sign-in${a.reason ? ` · ${a.reason}` : ''}` },
  AUTH_LOGOUT:           { sev: 'info',    s: () => 'Signed out' },
  AUTH_TOKEN_REFRESHED:  { sev: 'info',    s: () => 'Session refreshed' },
  AUTH_SESSION_REVOKED:  { sev: 'warning', s: (a) => `Session revoked${a.reason ? ` · ${a.reason}` : ''}` },
  AUTH_PIN_CHANGED:      { sev: 'info',    s: () => 'PIN changed' },
  AUTH_ROLE_CHANGED:     { sev: 'critical', s: (a) => `Role ${fmtShort(a.before?.role ?? a.role)} → ${fmtShort(a.role)}` },
  AUTH_USER_SUSPENDED:   { sev: 'critical', s: (a) => `User suspended${a.reason ? ` · ${a.reason}` : ''}` },
  AUTH_USER_REMOVED:     { sev: 'critical', s: (a) => `User removed · ${fmtShort(a.removedLabel)}` },
  AUTH_INVITE_SENT:      { sev: 'info',    s: (a) => `Invite sent · ${fmtShort(a.role)}` },
  AUTH_INVITE_ACCEPTED:  { sev: 'info',    s: () => 'Invite accepted' },
  AUTH_USER_REACTIVATED: { sev: 'info',    s: () => 'User reactivated' },
  AUTH_PIN_RESET:        { sev: 'critical', s: () => 'PIN reset' },
  SETTINGS_UPDATED:      { sev: 'info',    s: () => 'Setting updated' },

  // Devices
  DEVICE_APPROVED: { sev: 'info', s: () => 'Device approved' },
  DEVICE_DENIED:   { sev: 'warning', s: () => 'Device denied' },
  DEVICE_REVOKED:  { sev: 'info', s: () => 'Device revoked' },

  // POS
  POS_SALE_CREATED:       { sev: 'info',    s: (a) => joinParts(has(a.receiptNo) ? `Sale #${a.receiptNo}` : 'Sale recorded', has(a.totalKobo) && fmtNaira(a.totalKobo)) },
  POS_TOTAL_MISMATCH:     { sev: 'warning', s: (a) => `Sale total mismatch · expected ${fmtNaira(a.expected)}` },
  POS_NO_IDEMPOTENCY_KEY: { sev: 'info',    s: () => 'Sale without idempotency key (old build)' },
  POS_SALE_VOIDED:        { sev: 'warning', s: (a) => joinParts(has(a.receiptNo) ? `Sale #${a.receiptNo} voided` : 'Sale voided', has(a.reasonCode) && a.reasonCode) },
  POS_SALE_REFUNDED:      { sev: 'info',    s: (a) => joinParts(has(a.receiptNo) ? `Sale #${a.receiptNo} refunded` : 'Sale refunded', has(a.amountKobo) && fmtNaira(a.amountKobo)) },

  // Inventory
  INVENTORY_RECEIVED:            { sev: 'info',    s: (a) => joinParts('Stock received', has(a.quantity) ? `+${a.quantity} × ${medLabel(a) || 'item'}` : medLabel(a), a.batchNumber && `batch ${a.batchNumber}`) },
  INVENTORY_ADJUSTED:            { sev: 'warning', s: (a) => joinParts('Stock adjusted', has(a.delta) ? `${a.delta > 0 ? '+' : ''}${a.delta} × ${medLabel(a) || 'item'}` : medLabel(a), has(a.reasonCode) && a.reasonCode) },
  INVENTORY_ADJUSTMENT_APPROVED: { sev: 'info',    s: (a) => `Adjustment approved · #${fmtShort(a.adjustmentId)}` },
  INVENTORY_PRICE_CHANGED:       { sev: 'warning', s: (a) => joinParts(has(a.oldPrice) && has(a.newPrice) ? `Price ${a.oldPrice} → ${a.newPrice}` : 'Price changed', medLabel(a)) },
  INVENTORY_ARCHIVED:            { sev: 'info',    s: (a) => joinParts('Medication archived', medLabel(a), a.stockAtArchive ? `${a.stockAtArchive} in stock` : '') },

  // Alert delivery failures (P-11 digest cron)
  ALERT_DELIVERY_FAILED: { sev: 'warning', s: (a) => `Alert delivery failed · ${fmtShort(a.channel)}${a.failedFor ? ` · ${a.failedFor}` : ''}` },

// Contact reveal (Doc 2 §3.3, P-D3) — logged, rate-limited.
  ORDER_CONTACT_REVEALED: { sev: 'info', s: (a) => `Contact revealed${a.orderId ? ` · order #${a.orderId}` : ''}${a.field ? ` · ${a.field}` : ''}` },

  // Detection findings (P-12). Values are security.detection.*, so
  // categoryOf() routes them to the Security filter.
  DETECTION_BRUTE_FORCE:         { sev: 'warning',  s: (a) => `Brute force · ${a.count ?? '?'} failed sign-ins` },
  DETECTION_CREDENTIAL_STUFFING: { sev: 'critical', s: (a) => `Credential stuffing · ${a.accounts ?? '?'} accounts from one IP` },
  DETECTION_NEW_DEVICE:          { sev: 'info',     s: (a) => `New device${a.deviceId ? ` · ${fmtShort(a.deviceId)}` : ''}` },
  DETECTION_REFRESH_REUSE:       { sev: 'critical', s: () => 'Refresh token reused' },
  DETECTION_OFF_HOURS:           { sev: 'info',     s: (a) => a.blocked ? 'Off-hours action blocked' : 'Off-hours action' },
  DETECTION_VOID_DISCOUNT_ABUSE: { sev: 'warning',  s: (a) => `Void/discount abuse${a.voids != null ? ` · ${a.voids} voids` : ''}${a.voidRate != null ? ` · ${(a.voidRate * 100).toFixed(1)}%` : ''}` },
  DETECTION_STOCK_SHRINKAGE:     { sev: 'warning',  s: (a) => `Stock shrinkage${a.delta != null ? ` · ${a.delta} units` : ''}${a.units != null ? ` · ${a.units} units` : ''}` },
  DETECTION_PRICE_MANIPULATION:  { sev: 'warning',  s: (a) => `Price manipulation${a.pct != null ? ` · ${Number(a.pct).toFixed(1)}%` : ''}` },
  DETECTION_BULK_CANCELLATION:   { sev: 'warning',  s: (a) => `Bulk cancellation · ${a.count ?? '?'} orders` },
  DETECTION_PRIVILEGE_PROBING:   { sev: 'warning',  s: (a) => `Privilege probing · ${a.count ?? '?'} denied checks${a.revoke ? ' · session revoked' : ''}` },
  DETECTION_SALE_INTEGRITY:      { sev: 'warning',  s: () => 'Sale total mismatch blocked' },
  DETECTION_MONEY_SENSITIVE:     { sev: 'warning',  s: (a) => `Money-sensitive action · ${fmtShort(a.action)}` },
  DETECTION_DORMANT_WAKEUP:      { sev: 'info',     s: (a) => `Dormant account woke · ${a.inactiveDays ?? '?'} days` },
  DETECTION_PAYOUT_RISK:         { sev: 'critical', s: (a) => a.bankChangeInReview ? 'Payout risk · bank change in REVIEW' : 'Payout risk · bank change pending' },
  DETECTION_CONTACT_HARVESTING:  { sev: 'warning',  s: (a) => `Contact harvesting · ${a.count ?? '?'} reveals/hour` },


  // Step-up
  STEP_UP_GRANTED: { sev: 'info',    s: (a) => `Step-up granted · ${fmtShort(a.scope)} · ${fmtShort(a.tier)}` },
  STEP_UP_DENIED:  { sev: 'warning', s: (a) => `Step-up denied · ${fmtShort(a.scope)}${a.reason ? ` · ${a.reason}` : ''}` },

  // Capabilities and flags
  CAPABILITY_DENIED: { sev: 'warning', s: (a) => `Denied · ${fmtShort(a.capability)}${a.mode ? ` (${a.mode})` : ''}` },
  FLAG_CHANGED:      { sev: 'info',    s: (a) => `Flag ${fmtShort(a.before?.value)} → ${fmtShort(a.value)}` },

  // Bank destination lifecycle (P-08)
  BANK_CHANGE_REQUESTED:            { sev: 'critical', s: (a) => `Bank change requested · ••${fmtShort(a.newAccountLast4)}${a.nameMatch ? ` · ${a.nameMatch}` : ''}` },
  BANK_CHANGE_CANCELLED:            { sev: 'info',     s: (a) => `Bank change cancelled${a.reason ? ` · ${a.reason}` : ''}` },
  BANK_CHANGE_ACTIVATED:            { sev: 'critical', s: (a) => `Bank change activated · ••${fmtShort(a.newAccountLast4)}` },
  BANK_CHANGE_AUTO_PROMOTED_SETUP:  { sev: 'info',     s: () => 'First-time bank setup activated' },
  PAYOUT_HELD:                      { sev: 'warning',  s: (a) => `Payout held${a.reason ? ` · ${a.reason}` : ''}` },

  // Security
  RATE_LIMITED:           { sev: 'warning', s: (a) => `Rate limited · ${fmtShort(a.class)}` },
  SUSPICIOUS_TOKEN_REUSE: { sev: 'critical', s: () => 'Refresh-token reuse detected' },

  // Admin identity (Doc 3 A-01). Platform events: no pharmacyId, visibility 'admin', never in a pharmacy feed.
  ADMIN_CREATED:      { sev: 'critical', s: (a) => 'Admin created' + (a.via ? ' Â· ' + a.via : '') },
  ADMIN_ROLE_GRANTED: { sev: 'critical', s: (a) => 'Role granted Â· ' + fmtShort(a.role) },
  ADMIN_PASSWORD_CHANGED: { sev: 'warning', s: (a) => 'Admin password changed' + (a.via ? ' - ' + a.via : '') },
  ADMIN_MFA_ENROLLED: { sev: 'warning', s: () => 'Admin MFA enrolled' },
  ADMIN_ACTIVATED: { sev: 'critical', s: () => 'Admin account activated' },
  ADMIN_MFA_RESET: { sev: 'critical', s: () => 'Admin MFA reset' },
  ADMIN_INVITATION_REISSUED: { sev: 'warning', s: () => 'Admin invitation reissued' },
  ADMIN_ENROLMENT_LINK_ISSUED: { sev: 'critical', s: () => 'Admin enrolment link issued' },
  ADMIN_RECOVERY_CODE_USED: { sev: 'warning', s: (a) => 'Admin recovery code used' + (a.remaining !== undefined ? ' - ' + a.remaining + ' left' : '') },
  ADMIN_RECOVERY_CODES_REGENERATED: { sev: 'warning', s: () => 'Admin recovery codes regenerated' },
  // Report-a-problem (P-11)
  SECURITY_REPORTED: { sev: 'warning', s: (a) => `Staff reported a suspicious event${a.note ? ` · ${a.note}` : ''}` },
};

// Fill category from prefix; keep severity override if the row set it.
for (const [key, meta] of Object.entries(ACTION_META)) {
  const action = ACTIONS[key];
  if (!action) continue; // stray key in the map, ignore (dev error)
  meta.category = categoryOf(action);
  meta.severity = meta.sev;
  delete meta.sev;
}

// ---------------------------------------------------------------------------
// Cursor — opaque base64 of "ISO|id"
// ---------------------------------------------------------------------------
function encodeCursor(row) {
  return Buffer.from(`${row.occurredAt.toISOString()}|${row.id}`, 'utf8').toString('base64url');
}

function decodeCursor(str) {
  try {
    const [iso, id] = Buffer.from(str, 'base64url').toString('utf8').split('|');
    const occurredAt = new Date(iso);
    if (Number.isNaN(occurredAt.getTime())) return null;
    return { occurredAt, id: BigInt(id) };
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// buildWhere — the capability-aware scoping. The caller-supplied actorFilter is
// honoured only for holders of activity.view; self.activity forces self.
// ---------------------------------------------------------------------------
function buildWhere({ actor, pharmacyId, actorFilter, category, severity, from, to }) {
  const where = {
    pharmacyId,
    visibility: { in: ['pharmacy', 'both'] },
  };

  const canSeeAll = roleHasCapability(actor.role, 'activity.view');
  if (canSeeAll) {
    if (actorFilter) where.actorId = String(actorFilter);
  } else {
    // self.activity: ignore any caller-supplied actorFilter, force self
    where.actorId = String(actor.id);
  }

  if (severity) where.severity = severity;

  if (from || to) {
    where.occurredAt = {};
    if (from) where.occurredAt.gte = new Date(from);
    if (to) where.occurredAt.lte = new Date(to);
  }

  if (category) {
    const prefixes = prefixesForCategory(category);
    if (prefixes.length === 1) {
      where.action = { startsWith: prefixes[0] };
    } else if (prefixes.length > 1) {
      where.OR = prefixes.map((p) => ({ action: { startsWith: p } }));
    }
  }

  return where;
}

// ---------------------------------------------------------------------------
// Shape one event for the API. summary uses ACTION_META; unknown actions fall
// back to a readable stub so the feed never 500s on a new kind.
// ---------------------------------------------------------------------------
function shapeEvent(ev) {
  const meta = Object.entries(ACTIONS).find(([, v]) => v === ev.action);
  const key = meta ? meta[0] : null;
  const m = key ? ACTION_META[key] : null;
  // Rows written before the allow-list fix have no details, but the entity id is the
  // medication id for inventory events, so the label can still be recovered.
  let after = ev.after || {};
  if (after.medicationId == null && ev.entityType === 'MedicationAvailability' && ev.entityId != null) {
    after = { ...after, medicationId: ev.entityId };
  }
  const summary = m ? m.s(after) : String(ev.action);
  return {
    id: ev.id.toString(),
    occurredAt: ev.occurredAt,
    action: ev.action,
    category: m ? m.category : 'other',
    severity: ev.severity,
    outcome: ev.outcome,
    actor: {
      id: ev.actorId,
      role: ev.actorRole,
      label: ev.actorLabel || ev.actorId || 'system',
    },
    device: ev.deviceId,
    entity: ev.entityType ? { type: ev.entityType, id: ev.entityId } : null,
    summary,
    before: ev.before,
    after: ev.after,
  };
}

// ---------------------------------------------------------------------------
// listActivity
// ---------------------------------------------------------------------------
async function listActivity({ actor, pharmacyId, cursor, actorFilter, category, severity, from, to, limit }) {
  const take = Math.min(Number(limit) || DEFAULT_LIMIT, MAX_LIMIT);
  const where = buildWhere({ actor, pharmacyId, actorFilter, category, severity, from, to });

  if (cursor) {
    const decoded = decodeCursor(cursor);
    if (!decoded) {
      const err = new Error('Invalid cursor');
      err.code = 'VALIDATION_ERROR';
      throw err;
    }
    // (occurredAt, id) DESC — rows strictly before the cursor in that order
    where.AND = [
      {
        OR: [
          { occurredAt: { lt: decoded.occurredAt } },
          { occurredAt: decoded.occurredAt, id: { lt: decoded.id } },
        ],
      },
    ];
  }

  const rows = await prisma.auditEvent.findMany({
    where,
    orderBy: [{ occurredAt: 'desc' }, { id: 'desc' }],
    take: take + 1, // one extra to know if there is a next page
  });

  const hasMore = rows.length > take;
  const page = hasMore ? rows.slice(0, take) : rows;
  const nextCursor = hasMore && page.length > 0 ? encodeCursor(page[page.length - 1]) : null;

  return {
    items: page.map(shapeEvent),
    nextCursor,
  };
}

// ---------------------------------------------------------------------------
// summariseActivity — per-staff drill-down for one calendar day (server time)
// ---------------------------------------------------------------------------
async function summariseActivity({ actor, pharmacyId, targetActorId, date }) {
  if (!roleHasCapability(actor.role, 'activity.view')) {
    const err = new Error('Missing capability: activity.view');
    err.code = 'FORBIDDEN_CAPABILITY';
    throw err;
  }
  const dayStart = date ? new Date(`${date}T00:00:00Z`) : (() => { const d = new Date(); d.setUTCHours(0,0,0,0); return d; })();
  const dayEnd = new Date(dayStart.getTime() + 24 * 3600 * 1000);

  const actorIdStr = String(targetActorId);

  const [sales, voids, discounts, adjustments, lastEvent] = await Promise.all([
    prisma.sale.aggregate({
      where: { pharmacyId, cashierId: Number(targetActorId), createdAt: { gte: dayStart, lt: dayEnd }, status: 'COMPLETED' },
      _count: { _all: true },
      _sum: { totalKobo: true },
    }),
    prisma.auditEvent.count({
      where: { pharmacyId, actorId: actorIdStr, action: ACTIONS.POS_SALE_VOIDED, occurredAt: { gte: dayStart, lt: dayEnd } },
    }),
    prisma.sale.aggregate({
      where: { pharmacyId, cashierId: Number(targetActorId), createdAt: { gte: dayStart, lt: dayEnd } },
      _sum: { discountKobo: true },
    }),
    prisma.stockAdjustment.count({
      where: { pharmacyId, userId: Number(targetActorId), createdAt: { gte: dayStart, lt: dayEnd } },
    }),
    prisma.auditEvent.findFirst({
      where: { pharmacyId, actorId: actorIdStr },
      orderBy: { occurredAt: 'desc' },
      select: { occurredAt: true },
    }),
  ]);

  return {
    actorId: actorIdStr,
    date: dayStart.toISOString().slice(0, 10),
    sales: { count: sales._count._all, totalKobo: sales._sum.totalKobo || 0 },
    voids,
    discountKobo: discounts._sum.discountKobo || 0,
    adjustments,
    lastActiveAt: lastEvent ? lastEvent.occurredAt : null,
  };
}

// ---------------------------------------------------------------------------
// securityOverview — manager's "what's exposed right now" panel
// ---------------------------------------------------------------------------
async function securityOverview({ actor, pharmacyId }) {
  if (!roleHasCapability(actor.role, 'activity.view')) {
    const err = new Error('Missing capability: activity.view');
    err.code = 'FORBIDDEN_CAPABILITY';
    throw err;
  }

  const ninetyDaysAgo = new Date(Date.now() - 90 * 86400 * 1000);
  const thirtyDaysAgo = new Date(Date.now() - 30 * 86400 * 1000);
  const sevenDaysAgo  = new Date(Date.now() - 7  * 86400 * 1000);

  const activeUsers = await prisma.pharmacyUser.findMany({
    where: { pharmacyId, status: 'ACTIVE' },
    select: { id: true },
  });
  const activeUserIds = activeUsers.map((u) => u.id);

  const [oldPinHash, dormantUsers, staleDevices, pendingBankChanges, openCriticalAlerts] = await Promise.all([
    prisma.pharmacyUser.count({ where: { pharmacyId, status: 'ACTIVE', pinHashVersion: { lt: 2 } } }),
    prisma.pharmacyUser.count({ where: { pharmacyId, status: 'ACTIVE', lastActiveAt: { lt: ninetyDaysAgo } } }),
    activeUserIds.length > 0
    ? prisma.userDevice.count({
        where: {
            actorType: 'pharmacy_user',
            actorId: { in: activeUserIds },
            lastSeenAt: { lt: thirtyDaysAgo },
            revokedAt: null,
        },
        })
    : Promise.resolve(0),
    prisma.bankChange.findMany({
      where: { pharmacyId, status: { in: ['PENDING', 'REVIEW'] } },
      select: { id: true, status: true, newAccountLast4: true, nameMatch: true, holdUntil: true, createdAt: true },
      orderBy: { createdAt: 'desc' },
    }),
    prisma.auditEvent.count({ where: { pharmacyId, severity: 'critical', occurredAt: { gt: sevenDaysAgo } } }),
  ]);

  return {
    oldPinHash,
    dormantUsers,
    staleDevices,
    pendingBankChanges: pendingBankChanges.map((c) => ({
      id: c.id,
      status: c.status,
      last4: c.newAccountLast4,
      nameMatch: c.nameMatch,
      holdUntil: c.holdUntil,
      createdAt: c.createdAt,
    })),
    openCriticalAlerts,
  };
}

// ---------------------------------------------------------------------------
// reportEvent — staff flags a suspicious event. Best-effort (not FAIL_CLOSED):
// if the write throws, the caller sees a 500 and knows the report didn't land.
// ---------------------------------------------------------------------------
async function reportEvent({ actor, pharmacyId, targetEventId, note }) {
  if (!roleHasCapability(actor.role, 'self.report')) {
    const err = new Error('Missing capability: self.report');
    err.code = 'FORBIDDEN_CAPABILITY';
    throw err;
  }
  // V13k: the target event must belong to the caller pharmacy, or we would
  // let one pharmacy attach a 'reported' row to another pharmacy's event id.
  // Bad/non-numeric id => 404, never a 500 from BigInt().
  let targetBig;
  try { targetBig = BigInt(targetEventId); } catch (_) { targetBig = null; }
  if (targetBig === null) {
    const err = new Error('Event not found');
    err.code = 'NOT_FOUND';
    err.status = 404;
    throw err;
  }
  const target = await prisma.auditEvent.findFirst({
    where: { id: targetBig, pharmacyId },
    select: { id: true },
  });
  if (!target) {
    const err = new Error('Event not found');
    err.code = 'NOT_FOUND';
    err.status = 404;
    throw err;
  }

  await prisma.auditEvent.create({
    data: {
      kind: 'security',
      action: ACTIONS.SECURITY_REPORTED,
      outcome: 'success',
      severity: 'warning',
      actorType: 'user',
      actorId: String(actor.id),
      actorRole: actor.role,
      actorLabel: actor.name || actor.email || null,
      pharmacyId,
      entityType: 'AuditEvent',
      entityId: String(targetEventId),
      after: { targetEventId: String(targetEventId), note: note ? String(note).slice(0, 200) : null },
      visibility: 'pharmacy',
    },
  });
  return { ok: true };
}

// ---------------------------------------------------------------------------
// Dev-time assertion: every catalogue action has a meta row.
// This runs on require(); if it throws, the whole process fails fast rather
// than silently mis-rendering one feed row.
// ---------------------------------------------------------------------------
const missingMeta = Object.keys(ACTIONS).filter((k) => !ACTION_META[k]);
if (missingMeta.length > 0) {
  throw new Error(
    `pharmacy-activity.service.js: ACTION_META missing entries for ${missingMeta.join(', ')}`
  );
}

module.exports = {
  listActivity,
  summariseActivity,
  securityOverview,
  reportEvent,
  // exported for tests
  _internal: { ACTION_META, buildWhere, categoryOf, encodeCursor, decodeCursor, shapeEvent },
};
