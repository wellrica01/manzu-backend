/**
 * ADMIN IDLE CHECK (A-02)
 *
 * Pure helper used by the authenticate middleware. `lastSeen` is the live session row's
 * lastSeenAt. A missing value means "unknown", which is treated as not idle so a token
 * is never refused for lack of data; the refresh path enforces idle from the same column.
 */

const IDLE_MS = 15 * 60 * 1000;

function adminIsIdle(lastSeen, now = Date.now()) {
  if (!lastSeen) return false;
  const seen = new Date(lastSeen).getTime();
  if (Number.isNaN(seen)) return false;
  return now - seen > IDLE_MS;
}

module.exports = { IDLE_MS, adminIsIdle };