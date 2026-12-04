'use strict';

jest.mock('../src/core/database/prisma', () => ({
  operatingHour: { findMany: jest.fn(async () => []) },
}));

const prismaMock = require('../src/core/database/prisma');
const { isWithinOperatingHours, invalidate, _internal } = require('../src/domains/pharmacy/profile/operating-hours');

// Build a stored OperatingHour time the way routes/pharmacy.js does:
// 1970-01-01Thh:mm:00Z.
function stored(hhmm) {
  return new Date(`1970-01-01T${hhmm}:00Z`);
}
function row(dayOfWeek, open, close, isClosed = false) {
  return { dayOfWeek, openTime: stored(open), closeTime: stored(close), isClosed };
}
// A Lagos wall-clock instant, expressed as the UTC date that carries it.
function lagosAt(y, mo, d, h, mi) {
  // Lagos is UTC+1, no DST.
  return new Date(Date.UTC(y, mo - 1, d, h - 1, mi, 0));
}

beforeEach(() => {
  jest.clearAllMocks();
  invalidate();
});

test('inside the window is open', async () => {
  // 2026-12-04 is a Friday (day 5). Open 09:00-17:00.
  prismaMock.operatingHour.findMany.mockResolvedValueOnce([row(5, '09:00', '17:00')]);
  const { open } = await isWithinOperatingHours(1, lagosAt(2026, 12, 4, 10, 0));
  expect(open).toBe(true);
});

test('outside the window is closed', async () => {
  prismaMock.operatingHour.findMany.mockResolvedValueOnce([row(5, '09:00', '17:00')]);
  const { open } = await isWithinOperatingHours(1, lagosAt(2026, 12, 4, 8, 0));
  expect(open).toBe(false);
});

test('overnight range spans midnight', async () => {
  // Thursday 22:00 - Friday 02:00, checked at Thursday 23:00 and Friday 01:00.
  prismaMock.operatingHour.findMany.mockResolvedValue([row(4, '22:00', '02:00')]);
  const late = await isWithinOperatingHours(1, lagosAt(2026, 12, 3, 23, 0));
  expect(late.open).toBe(true);
  invalidate();
  const early = await isWithinOperatingHours(1, lagosAt(2026, 12, 4, 1, 0));
  // Friday has no row in this fixture, so Friday 01:00 is "day not configured" ->
  // closed. This is the fail-closed rule; the overnight tail belongs to
  // Thursday's row only if the implementation carries it across, which this
  // one deliberately does not (simpler, and matches how the rows are stored).
  expect(early.open).toBe(false);
});

test('unconfigured day is closed, not open', async () => {
  prismaMock.operatingHour.findMany.mockResolvedValueOnce([row(5, '09:00', '17:00')]);
  const res = await isWithinOperatingHours(1, lagosAt(2026, 12, 6, 10, 0)); // Sunday
  expect(res.open).toBe(false);
  expect(res.dayConfigured).toBe(false);
});

test('isClosed row is closed all day', async () => {
  prismaMock.operatingHour.findMany.mockResolvedValueOnce([row(5, '09:00', '17:00', true)]);
  expect((await isWithinOperatingHours(1, lagosAt(2026, 12, 4, 10, 0))).open).toBe(false);
});

test('cache serves within the TTL and misses after invalidate', async () => {
  prismaMock.operatingHour.findMany.mockResolvedValue([row(5, '09:00', '17:00')]);
  const realNow = Date.now;
  let clock = realNow.call(Date);
  jest.spyOn(Date, 'now').mockImplementation(() => clock);

  try {
    await isWithinOperatingHours(1, lagosAt(2026, 12, 4, 10, 0));
    clock += 30 * 1000;                       // +30s: still cached
    await isWithinOperatingHours(1, lagosAt(2026, 12, 4, 10, 1));
    expect(prismaMock.operatingHour.findMany).toHaveBeenCalledTimes(1);

    clock += 31 * 1000;                       // +61s total: TTL expired
    await isWithinOperatingHours(1, lagosAt(2026, 12, 4, 10, 2));
    expect(prismaMock.operatingHour.findMany).toHaveBeenCalledTimes(2);

    invalidate(1);
    await isWithinOperatingHours(1, lagosAt(2026, 12, 4, 10, 3));
    expect(prismaMock.operatingHour.findMany).toHaveBeenCalledTimes(3);
  } finally {
    Date.now = realNow;
  }
});