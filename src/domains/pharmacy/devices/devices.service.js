// src/domains/pharmacy/devices/devices.service.js
// P-13c: device management surface over the repository methods added in P-13b.
//
// The gate itself lives in middleware/auth.js (P-13b). This service is the
// write/read side the routes call. Authorization decisions live here, not in
// the routes: a caller may only see and revoke their OWN devices, and a
// manager may only approve/deny devices whose owning user is in their own
// pharmacy.
//
// Fail-closed audit: device.approved / device.denied / device.revoked are in
// the audit catalogue's FAIL_CLOSED set, so each state change and its audit
// row share one transaction. A failed audit write rolls the change back.

const prisma = require('../../../core/database/prisma');
const repo = require('../../auth/pharmacy/pharmacy-session.repository');
const sessionService = require('../../auth/pharmacy/pharmacy-session.service');
const pushService = require('../push/push.service');
const { createAuditLog } = require('../../../utils/audit-logger');
const { ACTIONS } = require('../../../core/audit/catalogue');
const { HTTP_STATUS } = require('../../../config/constants');

const ACTOR_TYPE = 'pharmacy_user';

function notFound() {
  const e = new Error('Device not found');
  e.status = HTTP_STATUS.NOT_FOUND;
  e.code = 'NOT_FOUND';
  return e;
}
function forbidden() {
  const e = new Error('You do not have permission to do this.');
  e.status = HTTP_STATUS.FORBIDDEN;
  e.code = 'FORBIDDEN_CAPABILITY';
  return e;
}

async function listOwnDevices(userId, currentDeviceId) {
  const rows = await repo.listDevicesForUser({ actorType: ACTOR_TYPE, actorId: userId });
  // UserDevice.id is BigInt; res.json() cannot serialise it (Part 9 rule).
  // listTeamDevices already does this; match it. Guard against a repo (or
  // mock) that returns undefined — the empty list is the correct response.
  if (!Array.isArray(rows)) return [];
  // P-16 C6: a whitelist, not a spread. The raw deviceId is the device-trust bearer (the
  // approval gate trusts the X-Device-Id header), so it is never listed; `current` is
  // computed here instead. publicKey is reduced to a boolean.
  return rows.map((d) => ({
    id: String(d.id),
    label: d.label ?? null,
    platform: d.platform ?? null,
    firstSeenAt: d.firstSeenAt,
    lastSeenAt: d.lastSeenAt,
    trusted: Boolean(d.trusted),
    approvedAt: d.approvedAt ?? null,
    revokedAt: d.revokedAt ?? null,
    current: Boolean(currentDeviceId) && d.deviceId === currentDeviceId,
    hasKey: Boolean(d.publicKey),
  }));
}

async function revokeOwnDevice({ userId, deviceRowId }) {
  const result = await prisma.$transaction(async (tx) => {
    const device = await repo.findDeviceById({ id: deviceRowId, tx });
    if (!device || device.actorType !== ACTOR_TYPE || device.actorId !== userId) {
      throw notFound();
    }
    await repo.revokeDevice({ id: device.id, tx });
    await createAuditLog({
      action: ACTIONS.DEVICE_REVOKED,
      entityType: 'UserDevice',
      entityId: device.id,
      details: { deviceId: device.deviceId, revokedById: userId, self: true },
      tx,
    });
    return { deviceId: device.deviceId, revoked: true };
  });
  // Same as manager deny: end the sessions, so the revoke is effective even
  // when the approval gate is off. Signs this user out everywhere.
  try {
    await sessionService.revokeAllForUser(userId);
  } catch (err) {
    console.error('Self-revoke revoke-all failed:', err && err.message);
  }
  return result;
}

async function listTeamDevices(pharmacyId) {
  // UserDevice.actorId is a plain int with no Prisma relation to PharmacyUser,
  // so this is a raw join, not a relation include.
  const rows = await prisma.$queryRaw`
    SELECT d.*, u.id AS user_id, u.name AS user_name, u.email AS user_email, u.role AS user_role, u.status AS user_status
    FROM "UserDevice" d
    JOIN "PharmacyUser" u ON u.id = d."actorId" AND d."actorType" = 'pharmacy_user'
    WHERE u."pharmacyId" = ${pharmacyId}::int
    ORDER BY d."lastSeenAt" DESC
  `;
  return rows.map((d) => ({
    id: String(d.id),
    deviceId: d.deviceId,
    label: d.label,
    platform: d.platform,
    trusted: d.trusted,
    revoked: d.revokedAt !== null,
    // The app reads revokedAt (a denied phone must show "Denied", not "Pending").
    revokedAt: d.revokedAt ?? null,
    firstSeenAt: d.firstSeenAt,
    lastSeenAt: d.lastSeenAt,
    approvedAt: d.approvedAt,
    user: { id: d.user_id, name: d.user_name, email: d.user_email, role: d.user_role, status: d.user_status },
  }));
}

async function approveDevice({ pharmacyId, approverUserId, deviceRowId }) {
  const result = await prisma.$transaction(async (tx) => {
    const row = await loadAndCheck(tx, pharmacyId, deviceRowId);
    await repo.approveDevice({ id: row.id, approvedById: approverUserId, tx });
    await createAuditLog({
      action: ACTIONS.DEVICE_APPROVED,
      entityType: 'UserDevice',
      entityId: row.id,
      details: { deviceId: row.deviceId, approvedById: approverUserId, userId: row.actorId },
      tx,
    });
    const managerIds = await activeManagerIdsForPharmacy(tx, pharmacyId);
    return { row, managerIds };
  });

  // After commit: notify managers. Push failure must not undo the approval.
  await notifyManagersSafe({
    managerIds: result.managerIds,
    title: 'Device approved',
    body: `A device was approved for team access.`,
    data: { type: 'device.approved', deviceId: result.row.deviceId, userId: String(result.row.actorId) },
    failedFor: 'device.approved',
    actorId: approverUserId,
    pharmacyId,
  });

  return { id: String(result.row.id), approved: true };
}

async function denyDevice({ pharmacyId, denierUserId, deviceRowId }) {
  const result = await prisma.$transaction(async (tx) => {
    const row = await loadAndCheck(tx, pharmacyId, deviceRowId);
    await repo.denyDevice({ id: row.id, tx });
    await createAuditLog({
      action: ACTIONS.DEVICE_DENIED,
      entityType: 'UserDevice',
      entityId: row.id,
      details: { deviceId: row.deviceId, deniedById: denierUserId, userId: row.actorId },
      tx,
    });
    const managerIds = await activeManagerIdsForPharmacy(tx, pharmacyId);
    return { row, managerIds };
  });

  // Deny is effective even when the gate is off: revoke sessions first,
  // so the notification ("your device was denied") arrives after the access
  // is already gone. If revokeAllForUser throws, we still want to tell managers.
  try {
    await sessionService.revokeAllForUser(result.row.actorId);
  } catch (err) {
    console.error('Deny revoke-all failed:', err && err.message);
  }

  await notifyManagersSafe({
    managerIds: result.managerIds,
    title: 'Device denied',
    body: `A device was denied access. If this was you, sign in from an approved device.`,
    data: { type: 'device.denied', deviceId: result.row.deviceId, userId: String(result.row.actorId) },
    failedFor: 'device.denied',
    actorId: denierUserId,
    pharmacyId,
  });

  return { id: String(result.row.id), denied: true };
}

// Load a device and confirm its owning user belongs to this pharmacy.
// Throws NOT_FOUND (not FORBIDDEN) when it doesn't, so a manager cannot probe
// for device ids in other pharmacies.
async function loadAndCheck(tx, pharmacyId, deviceRowId) {
  const rows = await tx.$queryRaw`
    SELECT d.id, d."deviceId", d."actorId", d."actorType"
    FROM "UserDevice" d
    JOIN "PharmacyUser" u ON u.id = d."actorId" AND d."actorType" = 'pharmacy_user'
    WHERE d.id = ${deviceRowId}::bigint AND u."pharmacyId" = ${pharmacyId}::int
    LIMIT 1
  `;
  const row = rows[0];
  if (!row) throw notFound();
  return row;
}

// Managers who should receive a device notification. ACTIVE only; soft-removed
// users (removedAt != null) and suspended users excluded.
async function activeManagerIdsForPharmacy(tx, pharmacyId) {
  const rows = await tx.pharmacyUser.findMany({
    where: {
      pharmacyId,
      role: 'MANAGER',
      status: 'ACTIVE',
      removedAt: null,
    },
    select: { id: true },
  });
  return rows.map(r => r.id);
}

// Best-effort post-commit push. Never throws. Writes alert.delivery.failed if
// the send could not confirm at least one delivery. Not in FAIL_CLOSED — the
// device state change already committed and must stand.
async function notifyManagersSafe({ managerIds, title, body, data, failedFor, actorId, pharmacyId }) {
  if (!managerIds || managerIds.length === 0) return;
  let outcome = null;
  let threw = null;
  try {
    outcome = await pushService.sendToUsers(managerIds, { title, body, data });
  } catch (err) {
    threw = err;
  }

  const failedToDeliver =
    threw != null || !outcome || outcome.sent === 0;
  if (!failedToDeliver) return;

  try {
    await createAuditLog({
      action: ACTIONS.ALERT_DELIVERY_FAILED,
      entityType: 'Pharmacy',
      entityId: pharmacyId,
      pharmacyId,
      userId: actorId,
      details: {
        channel: 'push',
        failedFor,
        reason: threw ? 'exception' : 'no_delivery',
      },
      // no tx — this is post-commit and best-effort
    });
  } catch (_) {
    // audit shim already swallows best-effort failures; this is belt-and-braces
  }
}

module.exports = { listOwnDevices, revokeOwnDevice, listTeamDevices, approveDevice, denyDevice };