// src/core/errors/codes.js
// The stable error catalogue from Doc 1 §5.4. One list, one source of truth.
// Any caller that returns an error body should take its `error` field from here.

const CODES = {
  // Auth / session (new for FND-05, but the codes exist now so the handler and
  // sendError already speak them; FND-05 starts emitting them).
  UNAUTHENTICATED:      { status: 401, message: 'Authentication required.' },
  INVALID_CREDENTIALS:  { status: 401, message: 'Invalid email or password.' },
  PASSWORD_REJECTED:    { status: 400, message: 'That password cannot be used. Choose a longer, less guessable one.' },
  MFA_CHALLENGE_INVALID: { status: 401, message: 'Your sign-in expired. Please start again.' },
  MFA_ENROLMENT_REQUIRED: { status: 403, message: 'Two-factor sign-in is required. Ask a SUPER_ADMIN for an enrolment link.' },
  RECOVERY_REVIEW_REQUIRED: { status: 403, message: 'Review your recovery codes to continue.' },
  INVITATION_INVALID:   { status: 400, message: 'This link is invalid or has expired. Ask a SUPER_ADMIN for a new one.' },
  PASSWORD_REQUIRED:    { status: 409, message: 'Set your password first.' },
  INVALID_MFA_CODE:     { status: 401, message: 'That code is not valid. Check the time on your phone and try again.' },
  MFA_ALREADY_ENROLLED: { status: 409, message: 'MFA is already set up.' },
  NO_PENDING_ENROLMENT: { status: 409, message: 'Start MFA setup first.' },
  MFA_NOT_ENROLLED:     { status: 409, message: 'Set up MFA first.' },
  TOKEN_EXPIRED:        { status: 401, message: 'Your session expired. Please sign in again.' },
  SESSION_REVOKED:      { status: 401, message: 'Your session ended. Please sign in again.' },
  ACCOUNT_LOCKED:       { status: 403, message: 'Too many attempts. Please try again later.' },
  ACCOUNT_SUSPENDED:    { status: 403, message: 'This account is suspended.' },
  PHARMACY_SUSPENDED:   { status: 403, message: 'This pharmacy is not currently active.' },
  PHARMACY_CLOSED:       { status: 403, message: 'This pharmacy has been closed.' },
  // Client contract (Doc 1 F7 / handover V10): the app build is below the
  // minimum this backend supports. Emitted when a gated route is called
  // with an X-App-Version below MIN_APP_VERSION. Login / refresh / me are
  // exempt so the user can still authenticate and learn they must update.
  APP_UPDATE_REQUIRED:  { status: 426, message: 'Please update the app to continue.' },
  PIN_CHANGE_REQUIRED:  { status: 403, message: 'You must set a new PIN before continuing.' },

  // Capability / step-up (FND-04, FND-08)
  FORBIDDEN_CAPABILITY: { status: 403, message: 'You do not have permission to do this.' },
  STEP_UP_REQUIRED:     { status: 403, message: 'Please confirm your PIN to continue.' },
  STEP_UP_INVALID:      { status: 403, message: 'The confirmation is no longer valid.' },
  SIGNATURE_INVALID: { status: 403, message: 'Device signature did not verify.' },
  // Device approval (P-13b, Doc 2 section 5.5)
  DEVICE_APPROVAL_REQUIRED: { status: 403, message: 'This device is waiting for manager approval.' },
  DEVICE_DENIED:            { status: 403, message: 'This device was denied access.' },

  // Rate limiting (FND-07)
  RATE_LIMITED:         { status: 429, message: 'Too many requests. Please try again shortly.' },

  // Approvals (Doc 2/3)
  APPROVAL_REQUIRED:    { status: 409, message: 'This action needs approval from a manager.' },
  COOLING_OFF:          { status: 409, message: 'This action is on a cooling-off hold.' },

  // Offline plan reserved (Doc 1 §8.4)
  IDEMPOTENCY_MISMATCH: { status: 422, message: 'This request conflicts with an earlier one.' },
  STALE_STATE:          { status: 409, message: 'The data changed while you were offline. Please refresh.' },
  
  // POS (P-09)
  TOTAL_MISMATCH:       { status: 409, message: 'The total changed while you were checking out. Please review the cart.' },
  INSUFFICIENT_STOCK:   { status: 409, message: 'One or more items are no longer available in that quantity.' },
  
  // Validation / not found / generic
  VALIDATION_ERROR:     { status: 400, message: 'Please check the details and try again.' },
  NOT_FOUND:            { status: 404, message: 'Not found.' },
  CONFLICT:             { status: 409, message: 'This conflicts with existing data.' },
  SERVER_ERROR:         { status: 500, message: 'Something went wrong. Please try again.' },

  // Legacy codes — kept for one release so every released mobile build keeps
  // matching them in normalizeErrorBody (manzu-mobile/src/api/errors.ts).
  NO_TOKEN:             { status: 401, message: 'No token provided.', legacy: true },
  INVALID_FORMAT:       { status: 401, message: 'Invalid authorization header.', legacy: true },
  INVALID_TOKEN:        { status: 401, message: 'Invalid token.', legacy: true },
  REFRESH_TOKEN_REUSED: { status: 401, message: 'Session ended. Please sign in again.', legacy: true },
};

// Map an AppError category (used by middleware/error-handler.js) to a code.
// Unknown categories fall through to SERVER_ERROR.
const CATEGORY_TO_CODE = {
  AUTH:          'UNAUTHENTICATED',
  VALIDATION:    'VALIDATION_ERROR',
  RATE_LIMIT:    'RATE_LIMITED',
  PAYMENT:       'SERVER_ERROR',
  STOCK:         'CONFLICT',
  DATABASE:      'SERVER_ERROR',
  EXTERNAL_API:  'SERVER_ERROR',
  SYSTEM:        'SERVER_ERROR',
  WEBHOOK:       'SERVER_ERROR',
};

function codeInfo(code) {
  return CODES[code] || CODES.SERVER_ERROR;
}

function isKnownCode(code) {
  return Object.prototype.hasOwnProperty.call(CODES, code);
}

function codeForStatus(status, fallback = 'SERVER_ERROR') {
  if (status === 400) return 'VALIDATION_ERROR';
  if (status === 401) return 'UNAUTHENTICATED';
  if (status === 403) return 'FORBIDDEN_CAPABILITY';
  if (status === 404) return 'NOT_FOUND';
  if (status === 409) return 'CONFLICT';
  if (status === 422) return 'IDEMPOTENCY_MISMATCH';
  if (status === 429) return 'RATE_LIMITED';
  return fallback;
}

module.exports = {
  CODES,
  CATEGORY_TO_CODE,
  codeInfo,
  isKnownCode,
  codeForStatus,
};