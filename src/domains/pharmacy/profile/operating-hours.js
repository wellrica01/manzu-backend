// src/domains/pharmacy/profile/operating-hours.js
//
// P-12 hook #8. The single owner of "is this pharmacy open at time T".
//
// The OperatingHour rows store a wall-clock time encoded as
// 1970-01-01Thh:mm:00Z (see routes/pharmacy.js, POST /operating-hours). That
// is a Lagos wall-clock the manager typed, not a UTC instant. Every reader
// must interpret it the same way, so the interpretation lives here and
// nowhere else. If the schema ever gains a real timezone column, this is the
// one file that changes.
//
// Unconfigured days are closed (fail-closed), not open.
// Overnight ranges (close < open) span midnight.

'use strict';

const prisma = require('../../../core/database/prisma');

const TZ = 'Africa/Lagos';
const CACHE_TTL_MS = 60 * 1000;
const cache = new Map(); // pharmacyId -> { at, result }

function toMinutes(hhmm) {
  if (hhmm == null) return null;
  const [h, m] = String(hhmm).split(':').map(Number);
  if (!Number.isInteger(h) || !Number.isInteger(m)) return null;
  return h * 60 + m;
}

// Extract the Lagos weekday (0=Sun) and minutes-since-midnight for a Date.
function lagosClock(at) {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: TZ,
    weekday: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(at);
  const get = (t) => parts.find((p) => p.type === t)?.value;
  const dayMap = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
  const day = dayMap[get('weekday')];
  const hour = Number(get('hour'));
  const minute = Number(get('minute'));
  return { day, minutes: hour * 60 + minute };
}

// Stored time -> minutes. The columns come back as Date objects at
// 1970-01-01Thh:mm:00Z, so read the UTC clock off them.
function storedMinutes(d) {
  if (!d) return null;
  const date = d instanceof Date ? d : new Date(d);
  if (Number.isNaN(date.getTime())) return null;
  return date.getUTCHours() * 60 + date.getUTCMinutes();
}

function evaluateRows(rows, at) {
  const { day, minutes } = lagosClock(at);
  const today = rows.find((r) => r.dayOfWeek === day);
  if (!today || today.isClosed) return { open: false, dayConfigured: Boolean(today) };

  const open = storedMinutes(today.openTime);
  const close = storedMinutes(today.closeTime);
  if (open == null || close == null) return { open: false, dayConfigured: true };

  if (open === close) return { open: false, dayConfigured: true }; // zero-length window
  if (open < close) {
    return { open: minutes >= open && minutes < close, dayConfigured: true };
  }
  // Overnight: open 22:00, close 02:00 -> open when >= 22:00 or < 02:00
  return { open: minutes >= open || minutes < close, dayConfigured: true };
}

async function isWithinOperatingHours(pharmacyId, at = new Date()) {
  const now = Date.now();
  const cached = cache.get(pharmacyId);
  if (cached && now - cached.cachedAt < CACHE_TTL_MS) return cached.result;

  const rows = await prisma.operatingHour.findMany({
    where: { pharmacyId },
    select: { dayOfWeek: true, openTime: true, closeTime: true, isClosed: true },
  });
  const result = evaluateRows(rows, at);
  cache.set(pharmacyId, { cachedAt: now, result });
  return result;
}

function invalidate(pharmacyId) {
  if (pharmacyId == null) cache.clear();
  else cache.delete(pharmacyId);
}

module.exports = { isWithinOperatingHours, invalidate, _internal: { lagosClock, storedMinutes, evaluateRows } };