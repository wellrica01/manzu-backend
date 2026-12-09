// src/core/auth/lockout.js
// Progressive lockout schedule for authentication. Pure: given the number of
// consecutive failures for an account, returns how long the account should
// remain locked.
//
// Doc 1 S5.3:
//   5 failures   -> 1 minute
//   8 failures   -> 15 minutes
//   12 failures  -> 1 hour + alert to the manager
//   A success    -> reset to 0
//
// The alert is emitted by the caller (lockout.compute returns { lockedUntil,
// shouldAlert, reason }); the caller decides how to notify.

const SCHEDULE = [
  { at: 5,  minutes: 1,  severity: 'lockout'  },
  { at: 8,  minutes: 15, severity: 'notify'   },
  { at: 12, minutes: 60, severity: 'critical', alert: true },
];

// Doc 3 4.4: five failures lock for 15 minutes; ten lock until a SUPER_ADMIN unlocks.
const ADMIN_SCHEDULE = [
  { at: 5,  minutes: 15, severity: 'lockout'  },
  { at: 10, indefinite: true, severity: 'critical', alert: true },
];

const INDEFINITE = new Date('9999-12-31T00:00:00.000Z');

/**
 * Given a failure count, return { lockedUntil, shouldAlert, minutes }.
 * lockedUntil is null when the count is below the first threshold.
 */
function computeLockout(failureCount, now = new Date(), schedule = SCHEDULE) {
  const n = Number(failureCount) || 0;
  // Walk from the highest threshold down; the first one we meet wins.
  for (let i = schedule.length - 1; i >= 0; i--) {
    const step = schedule[i];
    if (n >= step.at) {
      return {
        // An indefinite step stays locked until a SUPER_ADMIN unlocks the account.
        lockedUntil: step.indefinite ? INDEFINITE : new Date(now.getTime() + step.minutes * 60 * 1000),
        shouldAlert: Boolean(step.alert),
        severity: step.severity,
        minutes: step.indefinite ? null : step.minutes,
        indefinite: Boolean(step.indefinite),
      };
    }
  }
  return { lockedUntil: null, shouldAlert: false, minutes: 0, severity: null, indefinite: false };
}

function isLocked(lockedUntil, now = new Date()) {
  return Boolean(lockedUntil) && new Date(lockedUntil) > now;
}

module.exports = { computeLockout, isLocked, SCHEDULE, ADMIN_SCHEDULE, INDEFINITE };