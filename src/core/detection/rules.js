// src/core/detection/rules.js
//
// Detection rules registry — Doc 2 §7.2. Each rule is a PURE function on a
// read-only context supplied by the evaluator. No rule imports Prisma, no
// rule reads the clock (now is on ctx), no rule sends anything.
//
// Every action literal is bound to ACTIONS.* from the catalogue, so a rename
// fails at require time rather than silently making a rule a no-op.

'use strict';

const { ACTIONS } = require('../audit/catalogue');

const MIN = 60 * 1000;

function withinWindow(rows, now, windowMs) {
  const cutoff = now.getTime() - windowMs;
  return rows.filter(r => new Date(r.occurredAt || r.createdAt).getTime() >= cutoff);
}

function countBy(rows, keyFn) {
  const m = new Map();
  for (const r of rows) {
    const k = keyFn(r);
    m.set(k, (m.get(k) || 0) + 1);
  }
  return m;
}

const RULES = [
  {
    id: 'brute_force',
    name: 'Brute force',
    mode: 'inline',
    action: ACTIONS.DETECTION_BRUTE_FORCE,
    evaluate(ctx) {
      if (!ctx.throttle) return null;
      if (ctx.throttle.count < 8) return null;
      return {
        ruleId: 'brute_force',
        action: ACTIONS.DETECTION_BRUTE_FORCE,
        summary: `${ctx.throttle.count} failed sign-ins on one account in the window`,
        detail: { ruleId: 'brute_force', count: ctx.throttle.count, level: ctx.throttle.level },
      };
    },
  },

  {
    id: 'credential_stuffing',
    name: 'Credential stuffing',
    mode: 'inline',
    action: ACTIONS.DETECTION_CREDENTIAL_STUFFING,
    needs: () => ['recentEvents'],
    evaluate(ctx) {
      const rows = withinWindow(
        (ctx.recentEvents || []).filter(e => e.action === ACTIONS.AUTH_LOGIN_FAILED),
        ctx.now, 60 * MIN,
      );
      // Group by hashed IP: 10 accounts from one source, not 10 accounts
      // across the pharmacy (which fires on a busy Friday night).
      const byIp = new Map();
      for (const e of rows) {
        const ipHash = e.payload && e.payload.ipHash;
        const accountKey = e.payload && e.payload.accountKey;
        if (!ipHash || !accountKey) continue;
        if (!byIp.has(ipHash)) byIp.set(ipHash, new Set());
        byIp.get(ipHash).add(accountKey);
      }
      let worst = null;
      for (const [ipHash, accounts] of byIp) {
        if (accounts.size >= 10 && (!worst || accounts.size > worst.size)) {
          worst = { ipHash, size: accounts.size };
        }
      }
      if (!worst) return null;
      const accounts = { size: worst.size };
      return {
        ruleId: 'credential_stuffing',
        action: ACTIONS.DETECTION_CREDENTIAL_STUFFING,
        summary: `Failures across ${accounts.size} accounts in an hour`,
        detail: { ruleId: 'credential_stuffing', accounts: accounts.size },
      };
    },
  },

  {
    id: 'new_device',
    name: 'New device',
    mode: 'inline',
    action: ACTIONS.DETECTION_NEW_DEVICE,
    evaluate(ctx) {
      if (!ctx.event || ctx.event.action !== ACTIONS.DEVICE_APPROVED) {
        // The approval event itself is the trigger. Login-time "unseen
        // device" events are handled by P-13's approval push; this rule
        // only mirrors the decision into the manager feed.
        if (!ctx.event || ctx.event.action !== ACTIONS.DEVICE_DENIED) return null;
      }
      return {
        ruleId: 'new_device',
        action: ACTIONS.DETECTION_NEW_DEVICE,
        summary: `New device ${ctx.event.action === ACTIONS.DEVICE_APPROVED ? 'approved' : 'denied'}`,
        detail: { ruleId: 'new_device', deviceId: ctx.event.payload && ctx.event.payload.deviceId },
      };
    },
  },

  {
    id: 'refresh_reuse',
    name: 'Refresh-token reuse',
    mode: 'inline',
    action: ACTIONS.DETECTION_REFRESH_REUSE,
    evaluate(ctx) {
      if (!ctx.event || ctx.event.action !== ACTIONS.SUSPICIOUS_TOKEN_REUSE) return null;
      return {
        ruleId: 'refresh_reuse',
        action: ACTIONS.DETECTION_REFRESH_REUSE,
        summary: 'Rotated refresh token presented again',
        detail: { ruleId: 'refresh_reuse' },
      };
    },
  },

  {
    id: 'off_hours',
    name: 'Off-hours access',
    mode: 'inline',
    action: ACTIONS.DETECTION_OFF_HOURS,
    evaluate(ctx) {
      if (!ctx.settings || !ctx.settings.offHours) return null;
      const block = ctx.settings.staffOpeningHoursOnly === true;
      return {
        ruleId: 'off_hours',
        action: ACTIONS.DETECTION_OFF_HOURS,
        summary: block
          ? 'STAFF action outside operating hours (blocked)'
          : 'Action outside operating hours',
        detail: { ruleId: 'off_hours', blocked: block },
      };
    },
  },

  {
    id: 'void_discount_abuse',
    name: 'Void and discount abuse',
    mode: 'rollup',
    action: ACTIONS.DETECTION_VOID_DISCOUNT_ABUSE,
    needs: () => ['recentSales'],
    evaluate(ctx) {
      const sales = ctx.recentSales || [];
      if (sales.length < 20) return null;
      const voids = sales.filter(s => s.status === 'VOIDED').length;
      const voidRate = voids / sales.length;
      const byCashier = countBy(sales.filter(s => s.status === 'VOIDED'), s => s.cashierId);
      let worst = null;
      for (const [cashierId, n] of byCashier) {
        if (n > 3 && (!worst || n > worst.n)) worst = { cashierId, n };
      }
      if (voidRate <= 0.05 && !worst) return null;
      return {
        ruleId: 'void_discount_abuse',
        action: ACTIONS.DETECTION_VOID_DISCOUNT_ABUSE,
        summary: worst
          ? `Cashier ${worst.cashierId} has ${worst.n} voids in the window`
          : `Void rate ${(voidRate * 100).toFixed(1)}% exceeds 5%`,
        detail: { ruleId: 'void_discount_abuse', voidRate, voids, sample: sales.length, worst },
      };
    },
  },

  {
    id: 'stock_shrinkage',
    name: 'Stock shrinkage',
    mode: 'inline+rollup',
    action: ACTIONS.DETECTION_STOCK_SHRINKAGE,
    needs: () => ['recentAdjustments'],
    evaluate(ctx) {
      const s = ctx.settings || {};
      const threshold = s.adjustThresholdUnits != null ? s.adjustThresholdUnits : 20;

      if (ctx.event && ctx.event.action === ACTIONS.INVENTORY_ADJUSTED) {
        const delta = Number(ctx.event.payload && ctx.event.payload.delta);
        if (Number.isFinite(delta) && delta <= -threshold) {
          return {
            ruleId: 'stock_shrinkage',
            action: ACTIONS.DETECTION_STOCK_SHRINKAGE,
            summary: `Adjustment of ${delta} units on one line`,
            detail: { ruleId: 'stock_shrinkage', delta, threshold },
          };
        }
      }

      const rows = (ctx.recentAdjustments || []).filter(a => a.delta < 0);
      const byUser = new Map();
      for (const a of rows) {
        byUser.set(a.userId, (byUser.get(a.userId) || 0) + Math.abs(a.delta));
      }
      for (const [userId, units] of byUser) {
        if (units > threshold * 5) {
          return {
            ruleId: 'stock_shrinkage',
            action: ACTIONS.DETECTION_STOCK_SHRINKAGE,
            summary: `User ${userId} wrote off ${units} units in the window`,
            detail: { ruleId: 'stock_shrinkage', userId, units },
          };
        }
      }
      return null;
    },
  },

  {
    id: 'price_manipulation',
    name: 'Price manipulation',
    mode: 'inline',
    action: ACTIONS.DETECTION_PRICE_MANIPULATION,
    evaluate(ctx) {
      if (!ctx.event || ctx.event.action !== ACTIONS.INVENTORY_PRICE_CHANGED) return null;
      const p = ctx.event.payload || {};
      const cap = (ctx.settings && ctx.settings.priceChangeCapPct) != null
        ? ctx.settings.priceChangeCapPct
        : 30;
      if (p.newPrice === 0 || p.oldPrice === 0) {
        return {
          ruleId: 'price_manipulation',
          action: ACTIONS.DETECTION_PRICE_MANIPULATION,
          summary: 'Price set to zero',
          detail: { ruleId: 'price_manipulation', medicationId: p.medicationId },
        };
      }
      if (p.oldPrice > 0) {
        const pct = Math.abs((p.newPrice - p.oldPrice) / p.oldPrice) * 100;
        if (pct > cap) {
          return {
            ruleId: 'price_manipulation',
            action: ACTIONS.DETECTION_PRICE_MANIPULATION,
            summary: `Price changed ${pct.toFixed(1)}% (cap ${cap}%)`,
            detail: { ruleId: 'price_manipulation', medicationId: p.medicationId, pct },
          };
        }
      }
      return null;
    },
  },

  {
    id: 'bulk_cancellation',
    name: 'Bulk cancellation',
    mode: 'inline',
    action: ACTIONS.DETECTION_BULK_CANCELLATION,
    needs: () => ['recentEvents'],
    evaluate(ctx) {
      const cancelActions = new Set([
        ACTIONS.PHARMACY_ORDER_CANCELLED,
        ACTIONS.PHARMACY_ORDER_REJECTED,
        ACTIONS.ORDER_CANCELLED, // customer-initiated, if it ever reaches a pharmacy feed
      ]);
      const rows = withinWindow(
        (ctx.recentEvents || []).filter(e => cancelActions.has(e.action)),
        ctx.now, 10 * MIN,
      );
      if (rows.length < 5) return null;
      return {
        ruleId: 'bulk_cancellation',
        action: ACTIONS.DETECTION_BULK_CANCELLATION,
        summary: `${rows.length} cancellations in 10 minutes`,
        detail: { ruleId: 'bulk_cancellation', count: rows.length },
      };
    },
  },

  {
    id: 'privilege_probing',
    name: 'Privilege probing',
    mode: 'inline',
    action: ACTIONS.DETECTION_PRIVILEGE_PROBING,
    evaluate(ctx) {
      if (!ctx.event || ctx.event.action !== ACTIONS.CAPABILITY_DENIED) return null;
      if (!ctx.throttle) return null;
      if (ctx.throttle.count < 3) return null;
      const revoke = ctx.throttle.count >= 10 || ctx.throttle.level >= 1;
      return {
        ruleId: 'privilege_probing',
        action: ACTIONS.DETECTION_PRIVILEGE_PROBING,
        summary: `${ctx.throttle.count} denied capability checks in the window`,
        detail: {
          ruleId: 'privilege_probing',
          count: ctx.throttle.count,
          level: ctx.throttle.level,
          revoke,
        },
      };
    },
  },

  {
    id: 'sale_integrity',
    name: 'Sale integrity',
    mode: 'inline',
    action: ACTIONS.DETECTION_SALE_INTEGRITY,
    evaluate(ctx) {
      if (!ctx.event || ctx.event.action !== ACTIONS.POS_TOTAL_MISMATCH) return null;
      return {
        ruleId: 'sale_integrity',
        action: ACTIONS.DETECTION_SALE_INTEGRITY,
        summary: 'Client total differed from the server total',
        detail: {
          ruleId: 'sale_integrity',
          medicationCount: (ctx.event.payload && ctx.event.payload.medicationCount) || 0,
        },
      };
    },
  },

  {
    id: 'money_sensitive',
    name: 'Money-sensitive events',
    mode: 'inline',
    action: ACTIONS.DETECTION_MONEY_SENSITIVE,
    evaluate(ctx) {
      const sensitive = new Set([
        ACTIONS.AUTH_ROLE_CHANGED,
        ACTIONS.AUTH_PIN_RESET,
        ACTIONS.AUTH_USER_REMOVED,
        ACTIONS.BANK_CHANGE_REQUESTED,
        ACTIONS.BANK_CHANGE_ACTIVATED,
      ]);
      if (!ctx.event || !sensitive.has(ctx.event.action)) return null;
      return {
        ruleId: 'money_sensitive',
        action: ACTIONS.DETECTION_MONEY_SENSITIVE,
        summary: `Money-sensitive action: ${ctx.event.action}`,
        detail: { ruleId: 'money_sensitive', action: ctx.event.action },
      };
    },
  },

  {
    id: 'dormant_wakeup',
    name: 'Dormant account wake-up',
    mode: 'inline',
    action: ACTIONS.DETECTION_DORMANT_WAKEUP,
    evaluate(ctx) {
      if (!ctx.event || ctx.event.action !== ACTIONS.AUTH_LOGIN) return null;
      const days = ctx.event.payload && ctx.event.payload.inactiveDays;
      if (!(days >= 60)) return null;
      return {
        ruleId: 'dormant_wakeup',
        action: ACTIONS.DETECTION_DORMANT_WAKEUP,
        summary: `Sign-in after ${days} inactive days`,
        detail: { ruleId: 'dormant_wakeup', inactiveDays: days },
      };
    },
  },

  {
    id: 'payout_risk',
    name: 'Payout risk',
    mode: 'inline',
    action: ACTIONS.DETECTION_PAYOUT_RISK,
    evaluate(ctx) {
      if (!ctx.event) return null;
      const trigger = new Set([ACTIONS.PAYOUT_INITIATED, ACTIONS.PAYOUT_HELD]);
      if (!trigger.has(ctx.event.action)) return null;
      const p = ctx.event.payload || {};
      if (!p.bankChangePending && !p.bankChangeInReview) return null;
      return {
        ruleId: 'payout_risk',
        action: ACTIONS.DETECTION_PAYOUT_RISK,
        summary: p.bankChangeInReview
          ? 'Payout requested while a bank change is in REVIEW'
          : 'Payout requested while a bank change is pending',
        detail: { ruleId: 'payout_risk', bankChangeInReview: !!p.bankChangeInReview },
      };
    },
  },

  {
    id: 'contact_harvesting',
    name: 'Contact harvesting',
    mode: 'inline',
    action: ACTIONS.DETECTION_CONTACT_HARVESTING,
    needs: () => ['recentEvents'],
    evaluate(ctx) {
      const rows = withinWindow(
        (ctx.recentEvents || []).filter(e => e.action === ACTIONS.ORDER_CONTACT_REVEALED),
        ctx.now, 60 * MIN,
      );
      if (rows.length <= 30) return null;
      return {
        ruleId: 'contact_harvesting',
        action: ACTIONS.DETECTION_CONTACT_HARVESTING,
        summary: `${rows.length} contact reveals in an hour`,
        detail: { ruleId: 'contact_harvesting', count: rows.length },
      };
    },
  },
];

const byId = Object.freeze(Object.fromEntries(RULES.map(r => [r.id, r])));

module.exports = { RULES, byId };