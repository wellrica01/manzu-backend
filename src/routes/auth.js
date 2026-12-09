// src/routes/auth.js
// FND-07b3: authLimiter is mounted on the login routes (not the whole router,
// so a successful login does not consume the register budget); registerLimiter
// is mounted on /register. Both come from middleware/rate-limiting.js.
//
// The catch blocks now go through sendAuthError(), which honours error.status
// (401 / 403 / 429 from the login service and the throttle), sets the
// Retry-After header when retryAfterMs is present, and emits the FND-02 error
// code when one is available.

const z = require('zod');
const express = require('express');
const pharmacyAuthService = require('../domains/auth/pharmacy/pharmacy-auth.service');
const pharmacyAuthRepository = require('../domains/auth/pharmacy/pharmacy-auth.repository');
const { buildActorPayload } = require('../domains/auth/pharmacy/actor-payload');
const { clientFromRequest } = require('../core/authz/web-client');
const stepupService = require('../domains/auth/pharmacy/stepup.service');
const deviceKeyService = require('../domains/auth/pharmacy/device-key.service');
const prisma = require('../core/database/prisma');
const { deviceInfoFromRequest, deviceIdFromRequest, ipFromRequest } = require('../domains/auth/pharmacy/pharmacy-session.service');
const adminAuthService = require('../domains/auth/admin/admin-auth.service');
const { registerSchema, loginSchema, addUserSchema, editUserSchema, adminLoginSchema, acceptInviteSchema, createInviteUserSchema } = require('../utils/adminValidation');
const { authenticatePharmacy, authorizeRoles } = require('../middleware/auth');
const { requireCapability } = require('../core/authz/require-capability');
const { publicRoute } = require('../core/authz/public-route');
const { requireStepUp } = require('../core/authz/require-stepup');
const { authLimiter, registerLimiter } = require('../middleware/rate-limiting');
const router = express.Router();


/**
 * Emit an error using the FND-02 contract plus the Retry-After header when
 * the error carries a retryAfterMs. Status is error.status (fallback to
 * defaultStatus). Body includes error (code), message, requestId (only on 5xx,
 * so we do not leak ids for 4xx), and retryAfterSeconds for 429/403 lockout.
 */
function sendAuthError(res, error, requestId, defaultStatus) {
  const statusCode = Number.isInteger(error && error.status) ? error.status : defaultStatus;
  const isServerError = statusCode >= 500;

  if (error && typeof error.retryAfterMs === 'number' && error.retryAfterMs > 0) {
    const retryAfterSeconds = Math.max(1, Math.ceil(error.retryAfterMs / 1000));
    res.setHeader('Retry-After', String(retryAfterSeconds));
  }

  const body = {
    error: (error && error.code) || (isServerError ? 'SERVER_ERROR' : 'REQUEST_ERROR'),
    message: isServerError
      ? 'Internal server error'
      : (error && error.message) || 'Request failed',
  };
  if (isServerError && requestId) body.requestId = requestId;
  if (error && typeof error.retryAfterMs === 'number' && error.retryAfterMs > 0) {
    body.retryAfterSeconds = Math.max(1, Math.ceil(error.retryAfterMs / 1000));
  }
  return res.status(statusCode).json(body);
}

console.log('Auth routes loaded - using domain services with repository pattern');

// POST /auth/register - Register pharmacy and user
router.post('/register', registerLimiter, async (req, res) => {
  try {
    const { pharmacy, user } = registerSchema.parse(req.body);
    const { token, refreshToken, user: newUser, pharmacy: newPharmacy } = await pharmacyAuthService.registerPharmacyAndUser({ pharmacy, user, deviceInfo: deviceInfoFromRequest(req), meta: { deviceId: deviceIdFromRequest(req), ip: ipFromRequest(req), client: clientFromRequest(req) } });
    res.status(201).json({
      message: 'Registration successful',
      token,
      refreshToken,
      user: { id: newUser.id, email: newUser.email, name: newUser.name, role: newUser.role && newUser.role.toUpperCase() },
      pharmacy: { id: newPharmacy.id, name: newPharmacy.name },
    });
  } catch (error) {
    console.error('Registration error:', { message: error.message });
    if (error instanceof z.ZodError) {
      return res.status(400).json({ error: 'VALIDATION_ERROR', message: 'Validation error', errors: error.errors });
    }
    return sendAuthError(res, error, req.requestId, 500);
  }
});

// POST /auth/login - Login pharmacy user
router.post('/login', authLimiter, async (req, res) => {
  try {
    const { email, pin, signature, nonce } = loginSchema.parse(req.body);
    // P-16 C4: if a signature was sent, verify it against the device's
    // stored public key BEFORE handing to loginUser. PIN is still
    // required; this is the "PIN + device" second factor.
    if (signature && nonce) {
      const deviceId = deviceIdFromRequest(req);
      if (!deviceId) {
        return res.status(400).json({ error: 'VALIDATION_ERROR', message: 'X-Device-Id is required when signing.' });
      }
      // Look up the user by email first so we know the userId for the key.
      const user = await pharmacyAuthRepository.findPharmacyUserByEmail(email);
      if (!user) {
        // Same timing as the invalid-email login path: return the generic
        // auth failure. Do not disclose that the email is unknown.
        return sendAuthError(res, Object.assign(new Error('Invalid credentials'), { status: 401, code: 'INVALID_CREDENTIALS' }), req.requestId, 401);
      }
      try {
        await deviceKeyService.verifyDeviceSignature({ userId: user.id, deviceId, nonce, signature });
      } catch (err) {
        return sendAuthError(res, err, req.requestId, err.status || 403);
      }
    } else if (String(process.env.SEC_LOGIN_SIGNATURE || 'off').toLowerCase() !== 'off') {
      // P-16: a phone that holds an active device key should sign in with it. log = record and
      // continue; enforce = refuse PIN-only from that phone. Off by default.
      const deviceId = deviceIdFromRequest(req);
      if (deviceId) {
        const keyed = await pharmacyAuthRepository.findPharmacyUserByEmail(email);
        const hasActiveKey = keyed ? await deviceKeyService.deviceHasActiveKey({ userId: keyed.id, deviceId }) : false;
        const decision = deviceKeyService.loginSignatureDecision({
          mode: process.env.SEC_LOGIN_SIGNATURE,
          hasSignature: false,
          hasActiveKey,
        });
        if (decision !== 'allow') {
          require('../core/audit/security-event').record(prisma, {
            action: 'security.login.signature_missing',
            entityType: 'PharmacyUser',
            entityId: keyed.id,
            severity: 'warning',
            after: { mode: String(process.env.SEC_LOGIN_SIGNATURE).toLowerCase(), blocked: decision === 'block' },
          }).catch(() => {});
        }
        if (decision === 'block') {
          return sendAuthError(
            res,
            Object.assign(new Error('This phone is set up for device sign-in. Sign in with this device.'), { status: 403, code: 'SIGNATURE_REQUIRED' }),
            req.requestId,
            403,
          );
        }
      }
    }
    const { token, refreshToken, user, pharmacy } = await pharmacyAuthService.loginUser({ email, pin, deviceInfo: deviceInfoFromRequest(req), meta: { deviceId: deviceIdFromRequest(req), ip: ipFromRequest(req), client: clientFromRequest(req) } });
    const payload = await buildActorPayload(user, pharmacy, clientFromRequest(req));
    res.status(200).json({
      message: 'Login successful',
      token,
      refreshToken,
      user: { id: user.id, email: user.email, name: user.name, role: user.role && user.role.toUpperCase() },
      // G11: status and isActive are returned (not blocked), so the app can show a banner (PLAN D4).
      pharmacy: { id: pharmacy.id, name: pharmacy.name, status: pharmacy.status, isActive: pharmacy.isActive },
      ...payload,
    });
  } catch (error) {
    console.error('Login error:', { message: error.message });
    if (error instanceof z.ZodError) {
      return res.status(400).json({ error: 'VALIDATION_ERROR', message: 'Validation error', errors: error.errors });
    }
    return sendAuthError(res, error, req.requestId, 500);
  }
});

// POST /auth/admin/login - Login admin
router.post('/admin/login', authLimiter, async (req, res) => {
  try {
    const { email, password } = adminLoginSchema.parse(req.body);
    const { token, admin } = await adminAuthService.loginAdmin({ email, password });
    res.status(200).json({
      message: 'Admin login successful',
      token,
      admin: { id: admin.id, email: admin.email, name: admin.name, role: admin.role && admin.role.toUpperCase() },
    });
  } catch (error) {
    console.error('Admin login error:', { message: error.message });
    if (error instanceof z.ZodError) {
      return res.status(400).json({ error: 'VALIDATION_ERROR', message: 'Validation error', errors: error.errors });
    }
    return sendAuthError(res, error, req.requestId, 500);
  }
});

// POST /auth/add-user - Add new pharmacy user (manager only)
router.post('/add-user', authenticatePharmacy, authorizeRoles('MANAGER'), requireCapability('team.manage', { tier: 'T2', rate: 'team' }), async (req, res) => {
  try {
    const { name, email, pin, role } = addUserSchema.parse(req.body);
    const pharmacyId = req.user.pharmacyId;
    const user = await pharmacyAuthService.addPharmacyUser({ name, email, pin, role, pharmacyId });
    res.status(201).json({
      message: 'User added successfully',
      user: { id: user.id, name: user.name, email: user.email, role: user.role && user.role.toUpperCase() },
    });
  } catch (error) {
    console.error('Add user error:', { message: error.message });
    if (error instanceof z.ZodError) {
      return res.status(400).json({ error: 'VALIDATION_ERROR', message: 'Validation error', errors: error.errors });
    }
    return sendAuthError(res, error, req.requestId, 500);
  }
});

// PATCH /auth/users/:userId - Edit pharmacy user (manager only)
router.patch('/users/:userId', authenticatePharmacy, authorizeRoles('MANAGER'), requireCapability('team.manage', { tier: 'T2', rate: 'team' }), async (req, res) => {
  try {
    const { userId } = req.params;
    if (isNaN(parseInt(userId))) {
      return res.status(400).json({ error: 'VALIDATION_ERROR', message: 'Invalid user ID' });
    }
    const { name, email, pin, role } = editUserSchema.parse(req.body);
    const managerId = req.user.userId;
    const pharmacyId = req.user.pharmacyId;
    const updatedUser = await pharmacyAuthService.editPharmacyUser(Number(userId), { name, email, pin, role }, managerId, pharmacyId);
    res.status(200).json({
      message: 'User updated successfully',
      user: { id: updatedUser.id, name: updatedUser.name, email: updatedUser.email, role: updatedUser.role && updatedUser.role.toUpperCase() },
    });
  } catch (error) {
    console.error('Edit user error:', { message: error.message });
    if (error instanceof z.ZodError) {
      return res.status(400).json({ error: 'VALIDATION_ERROR', message: 'Validation error', errors: error.errors });
    }
    return sendAuthError(res, error, req.requestId, 500);
  }
});

// DELETE /auth/users/:userId - Delete pharmacy user (manager only)
router.delete('/users/:userId', authenticatePharmacy, authorizeRoles('MANAGER'), requireCapability('team.manage', { tier: 'T2', rate: 'team' }), async (req, res) => {
  try {
    const { userId } = req.params;
    if (isNaN(parseInt(userId))) {
      return res.status(400).json({ error: 'VALIDATION_ERROR', message: 'Invalid user ID' });
    }
    const managerId = req.user.userId;
    const pharmacyId = req.user.pharmacyId;
    await pharmacyAuthService.deletePharmacyUser(Number(userId), managerId, pharmacyId);
    res.status(200).json({ message: 'User deleted successfully' });
  } catch (error) {
    console.error('Delete user error:', { message: error.message });
    return sendAuthError(res, error, req.requestId, 500);
  }
});

// PATCH /auth/change-password - Change pharmacy user PIN
router.patch('/change-password', authenticatePharmacy, requireCapability('self.pin.change', { tier: 'T2', rate: 'pin_change' }), async (req, res) => {
  try {
    const { currentPin, newPin } = req.body;

    if (!currentPin || !newPin) {
      return res.status(400).json({ error: 'VALIDATION_ERROR', message: 'Current and new PIN are required' });
    }

    if (!/^\d{6}$/.test(newPin)) {
      return res.status(400).json({ error: 'VALIDATION_ERROR', message: 'New PIN must be exactly 6 digits' });
    }

    const { userId } = req.user;
    const result = await pharmacyAuthService.changePharmacyUserPin(userId, currentPin, newPin);

    if (!result.success) {
      return res.status(400).json({ error: 'VALIDATION_ERROR', message: result.message });
    }

    res.status(200).json({ message: 'PIN changed successfully' });
  } catch (error) {
    console.error('Change PIN error:', { message: error.message });
    return sendAuthError(res, error, req.requestId, 500);
  }
});

// POST /auth/step-up - Issue a step-up token (FND-08a)
//
// Verifies the PIN (same bcrypt cost as login and change-pin), throttles
// attempts, and returns a 5-minute step-up token bound to the current session.
// The token is used by requireStepUp(scope) on the routes that need it (Doc 2
// for banking, Doc 3 for admin actions). Nothing requires step-up yet.
//
// T3 scopes return APPROVAL_REQUIRED; FND-08 does not issue T3.
router.post('/step-up', authenticatePharmacy, async (req, res) => {
  try {
    const { pin, scope, signature, nonce } = req.body || {};
    if (!scope || typeof scope !== 'string') {
      return res.status(400).json({ error: 'VALIDATION_ERROR', message: 'Scope is required.' });
    }
    // P-16 C4: T3 scopes need a signature + nonce (device key). T1/T2
    // scopes need a PIN. The service decides refusal for a T3 with no
    // signature (APPROVAL_REQUIRED); the route only enforces the shape.
    const isT3 = stepupService.isT3Scope(scope);
    if (!isT3 && (!pin || typeof pin !== 'string')) {
      return res.status(400).json({ error: 'VALIDATION_ERROR', message: 'PIN is required.' });
    }
    if (isT3 && (!signature || typeof signature !== 'string' || !nonce || typeof nonce !== 'string')) {
      return res.status(400).json({ error: 'VALIDATION_ERROR', message: 'Signature and nonce are required for this scope.' });
    }
    const result = await stepupService.issueStepUp({
      userId: req.user.userId,
      sessionId: req.user.sid,
      pin,
      scope,
      signature,
      nonce,
      deviceId: deviceIdFromRequest(req),
    });

    if (!result.ok) {
      const status =
        result.code === 'RATE_LIMITED' || result.code === 'ACCOUNT_LOCKED' ? 429 :
        result.code === 'APPROVAL_REQUIRED' ? 409 :
        403;
      const err = new Error(result.message);
      err.status = status;
      err.code = result.code;
      if (result.retryAfterMs) err.retryAfterMs = result.retryAfterMs;
      return sendAuthError(res, err, req.requestId, status);
    }
    return res.status(200).json({
      message: 'Step-up granted',
      token: result.token,
      scope: result.scope,
      tier: result.tier,
      expiresAt: result.expiresAt,
    });
  } catch (error) {
    console.error('Step-up error:', { message: error.message });
    return sendAuthError(res, error, req.requestId, 500);
  }
});

// POST /auth/challenge - issue a 60s nonce for device-bound login or T3
// step-up (P-16). Self.devices is the capability (the caller is proving
// possession of their own device key, not a manager action).
router.post('/challenge', authenticatePharmacy,
  requireCapability('self.devices', { tier: 'T0', rate: 'session' }),
  async (req, res) => {
    try {
      const deviceId = deviceIdFromRequest(req);
      if (!deviceId) {
        return res.status(400).json({ error: 'VALIDATION_ERROR', message: 'X-Device-Id is required.' });
      }
      const result = await deviceKeyService.issueChallenge({
        userId: req.user.userId,
        deviceId,
      });
      return res.status(200).json({
        nonce: result.nonce,
        expiresAt: result.expiresAt.toISOString(),
      });
    } catch (error) {
      if (error && error.code && error.status) {
        return sendAuthError(res, error, req.requestId, error.status);
      }
      console.error('Challenge error:', { message: error.message });
      return sendAuthError(res, error, req.requestId, 500);
    }
  }
);


// POST /auth/login-challenge - nonce for device-bound login (P-16 C5).
// Public: the caller has no session yet. The nonce is useless without the device's
// private key, and the response never reveals whether the email or a key exists
// (see issueLoginChallenge). Same limiter as /login.
router.post('/login-challenge', authLimiter, publicRoute('caller has no session yet; the nonce is useless without the device private key and the response is identical whether or not the email or key exists'), async (req, res) => {
  try {
    const deviceId = deviceIdFromRequest(req);
    if (!deviceId) {
      return res.status(400).json({ error: 'VALIDATION_ERROR', message: 'X-Device-Id is required.' });
    }
    const rawEmail = req.body && req.body.email;
    if (typeof rawEmail !== 'string' || !rawEmail.trim() || rawEmail.length > 200) {
      return res.status(400).json({ error: 'VALIDATION_ERROR', message: 'Email is required.' });
    }
    const user = await pharmacyAuthRepository.findPharmacyUserByEmail(rawEmail.trim().toLowerCase());
    const result = await deviceKeyService.issueLoginChallenge({ userId: user ? user.id : null, deviceId });
    return res.status(200).json({ nonce: result.nonce, expiresAt: result.expiresAt.toISOString() });
  } catch (error) {
    if (error && error.code && error.status) {
      return sendAuthError(res, error, req.requestId, error.status);
    }
    console.error('Login challenge error:', { message: error && error.message });
    return sendAuthError(res, error, req.requestId, 500);
  }
});

// POST /auth/devices/:id/key - register or rotate a device public key
// (P-16 C3). The caller proves possession of the private key by signing
// the nonce they got from POST /auth/challenge. The stored key is what
// the login/step-up verifiers check against (C4).
router.post('/devices/:id/key', authenticatePharmacy,
  requireCapability('self.devices', { tier: 'T0', rate: 'session' }),
  async (req, res) => {
    try {
      const deviceRowId = Number(req.params.id);
      if (!Number.isInteger(deviceRowId) || deviceRowId <= 0) {
        return res.status(400).json({ error: 'VALIDATION_ERROR', message: 'Invalid device id.' });
      }
      const { publicKey, signature, nonce } = req.body || {};
      const deviceId = deviceIdFromRequest(req);
      if (!deviceId) {
        return res.status(400).json({ error: 'VALIDATION_ERROR', message: 'X-Device-Id is required.' });
      }

      // The `:id` in the path is a stable handle for the UI; the actual
      // lookup is by (actorType, userId, deviceId), which is what the
      // header claims. If the caller passes an id that doesn't match
      // their header, we 404 on the header lookup — never let them
      // register a key on someone else's device row.
      const device = await prisma.userDevice.findUnique({
        where: { id: deviceRowId },
        select: { actorId: true, deviceId: true },
      });
      if (!device || device.actorId !== req.user.userId || device.deviceId !== deviceId) {
        return res.status(404).json({ error: 'NOT_FOUND', message: 'Device not found.' });
      }

      await deviceKeyService.registerDeviceKey({
        userId: req.user.userId,
        deviceId,
        publicKey,
        signature,
        nonce,
      });
      return res.status(200).json({ message: 'Device key registered' });
    } catch (error) {
      if (error && error.code && error.status) {
        return sendAuthError(res, error, req.requestId, error.status);
      }
      console.error('Register device key error:', { message: error.message });
      return sendAuthError(res, error, req.requestId, 500);
    }
  }
);

// ============================================================================
// P-06: invite, suspend, reactivate, pin-reset (Doc 2 section 5.2)
// ============================================================================

// POST /auth/invite/accept - Public: invitee sets their PIN and becomes ACTIVE.
router.post('/invite/accept', authLimiter, publicRoute('invitee has no account yet; the invite code is their credential'), async (req, res) => {
  try {
    const parsed = acceptInviteSchema.parse(req.body);
    const result = await pharmacyAuthService.acceptInvite({
      email: parsed.email,
      code: parsed.code,
      pin: parsed.pin,
      deviceInfo: parsed.deviceInfo || deviceInfoFromRequest(req),
      meta: { deviceId: parsed.deviceId || deviceIdFromRequest(req), ip: ipFromRequest(req), client: clientFromRequest(req) },
    });
    const actorPayload = await buildActorPayload(result.user, result.pharmacy, clientFromRequest(req));
    res.status(200).json({
      message: 'Invite accepted',
      token: result.token,
      refreshToken: result.refreshToken,
      user: { id: result.user.id, email: result.user.email, name: result.user.name, role: result.user.role && result.user.role.toUpperCase() },
      pharmacy: { id: result.pharmacy.id, name: result.pharmacy.name, status: result.pharmacy.status, isActive: result.pharmacy.isActive },
      ...actorPayload,
    });
  } catch (error) {
    if (error instanceof z.ZodError) {
      return res.status(400).json({ error: 'VALIDATION_ERROR', message: 'Validation error', errors: error.errors });
    }
    return sendAuthError(res, error, req.requestId, 500);
  }
});

// POST /auth/users/:userId/invite - Manager issues (or re-issues) an invite code.
router.post('/users/:userId/invite', authenticatePharmacy, authorizeRoles('MANAGER'), requireCapability('team.invite', { tier: 'T2', rate: 'team' }), async (req, res) => {
  try {
    const { userId } = req.params;
    if (isNaN(parseInt(userId))) {
      return res.status(400).json({ error: 'VALIDATION_ERROR', message: 'Invalid user ID' });
    }
    const result = await pharmacyAuthService.createInvite(Number(userId), req.user.userId, req.user.pharmacyId);
    res.status(200).json({ message: 'Invite created', code: result.code, expiresAt: result.expiresAt.toISOString() });
  } catch (error) {
    return sendAuthError(res, error, req.requestId, 500);
  }
});



// POST /auth/users - Create an INVITED pharmacy user and issue the first
// invite code (P-06b, Doc 2 §5.2). No PIN: the invitee sets it at
// POST /auth/invite/accept. The code is returned once; it is not stored
// in plaintext and cannot be re-read.
router.post('/users', authenticatePharmacy, authorizeRoles('MANAGER'), requireCapability('team.invite', { tier: 'T2', rate: 'team' }), async (req, res) => {
  try {
    const parsed = createInviteUserSchema.parse(req.body);
    const result = await pharmacyAuthService.createInvitedUser({
      name: parsed.name,
      email: parsed.email,
      role: parsed.role,
      pharmacyId: req.user.pharmacyId,
      createdById: req.user.userId,
    });
    res.status(201).json({
      message: 'Invite created',
      user: result.user,
      code: result.code,
      expiresAt: result.expiresAt.toISOString(),
    });
  } catch (error) {
    if (error instanceof z.ZodError) {
      return res.status(400).json({ error: 'VALIDATION_ERROR', message: 'Validation error', errors: error.errors });
    }
    return sendAuthError(res, error, req.requestId, 500);
  }
});

// POST /auth/users/:userId/suspend - Manager suspends an ACTIVE user.
router.post('/users/:userId/suspend', authenticatePharmacy, authorizeRoles('MANAGER'), requireCapability('team.suspend', { tier: 'T2', rate: 'team' }), async (req, res) => {
  try {
    const { userId } = req.params;
    if (isNaN(parseInt(userId))) {
      return res.status(400).json({ error: 'VALIDATION_ERROR', message: 'Invalid user ID' });
    }
    await pharmacyAuthService.suspendPharmacyUser(Number(userId), req.user.userId, req.user.pharmacyId);
    res.status(200).json({ message: 'User suspended' });
  } catch (error) {
    return sendAuthError(res, error, req.requestId, 500);
  }
});

// POST /auth/users/:userId/reactivate - Manager reactivates a SUSPENDED user.
router.post('/users/:userId/reactivate', authenticatePharmacy, authorizeRoles('MANAGER'), requireCapability('team.suspend', { tier: 'T2', rate: 'team' }), async (req, res) => {
  try {
    const { userId } = req.params;
    if (isNaN(parseInt(userId))) {
      return res.status(400).json({ error: 'VALIDATION_ERROR', message: 'Invalid user ID' });
    }
    const result = await pharmacyAuthService.reactivatePharmacyUser(Number(userId), req.user.userId, req.user.pharmacyId);
    res.status(200).json({ message: 'User reactivation pending accept', code: result.code, expiresAt: result.expiresAt.toISOString() });
  } catch (error) {
    return sendAuthError(res, error, req.requestId, 500);
  }
});

// POST /auth/users/:userId/pin-reset - Manager resets a user's PIN.
router.post('/users/:userId/pin-reset', authenticatePharmacy, authorizeRoles('MANAGER'), requireCapability('team.pin.reset', { tier: 'T2', rate: 'team' }), async (req, res) => {
  try {
    const { userId } = req.params;
    if (isNaN(parseInt(userId))) {
      return res.status(400).json({ error: 'VALIDATION_ERROR', message: 'Invalid user ID' });
    }
    const result = await pharmacyAuthService.resetPharmacyUserPin(Number(userId), req.user.userId, req.user.pharmacyId);
    res.status(200).json({ message: 'PIN reset initiated', code: result.code, expiresAt: result.expiresAt.toISOString() });
  } catch (error) {
    return sendAuthError(res, error, req.requestId, 500);
  }
});

// POST /auth/manager/transfer - Manager promotes a user to MANAGER and demotes
// themselves (or another MANAGER). T3 capability + step-up (enforced when
// SEC_STEPUP_ENFORCE=enforce; today it is off). Both users are signed out.
router.post('/manager/transfer', authenticatePharmacy, authorizeRoles('MANAGER'), requireCapability('team.role.change', { tier: 'T3', rate: 'team' }), requireStepUp('manager.transfer'), async (req, res) => {
  try {
    const { fromUserId, toUserId } = req.body || {};
    if (!Number.isInteger(fromUserId) || !Number.isInteger(toUserId)) {
      return res.status(400).json({ error: 'VALIDATION_ERROR', message: 'fromUserId and toUserId must be integers' });
    }
    const result = await pharmacyAuthService.transferManager(fromUserId, toUserId, req.user.userId, req.user.pharmacyId);
    res.status(200).json({ message: 'Manager transferred', user: result.user });
  } catch (error) {
    return sendAuthError(res, error, req.requestId, 500);
  }
});

module.exports = router;