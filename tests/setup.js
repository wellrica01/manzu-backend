// tests/setup.js
// Minimal Jest setup (package.json `setupFilesAfterEnv`). Never touches a real database.

// ---------------------------------------------------------------------------
// Global SDK mocks. app.js imports every route, and each route pulls in its own
// SDKs. Some are ESM-only (expo-server-sdk) or native/network heavy, so we stub
// them once here instead of per test. Plain functions/classes (not jest.fn) are
// used so `restoreMocks: true` cannot wipe them.
// ---------------------------------------------------------------------------
jest.mock('expo-server-sdk', () => ({
  Expo: class {
    static isExpoPushToken() { return true; }
    chunkPushNotifications(msgs) { return [msgs]; }
    async sendPushNotificationsAsync() { return []; }
    async getPushNotificationReceiptsAsync() { return {}; }
    chunkPushNotificationReceiptIds(ids) { return [ids]; }
  },
}));

jest.mock('twilio', () => () => ({ messages: { create: async () => ({}) } }));
jest.mock('@sendgrid/mail', () => ({ setApiKey: () => {}, send: async () => {} }));
jest.mock('@sentry/profiling-node', () => ({ nodeProfilingIntegration: () => ({}) }));
jest.mock('@supabase/supabase-js', () => ({ createClient: () => ({}) }));

// ---------------------------------------------------------------------------
// Environment
// ---------------------------------------------------------------------------
process.env.NODE_ENV = 'test';
process.env.SENTRY_DSN = '';
process.env.SENTRY_ENVIRONMENT = 'test';
process.env.SENTRY_TRACES_SAMPLE_RATE = '0';
process.env.SENTRY_PROFILES_SAMPLE_RATE = '0';

// validateJWTSecret refuses weak or missing secrets; tests importing app.js must satisfy it.
// Canonical test env. Unconditional on purpose: any test file that mutates
// these must not be able to leak a different value into a later file.
process.env.JWT_SECRET = 'test-secret-0123456789abcdef0123456789abcdef-OK';
process.env.STEPUP_SECRET = 'stepup-test-secret-0123456789abcdef0123456789';
process.env.stepup = process.env.STEPUP_SECRET; // lowercase key used by stepup.service

// Silence noise unless TEST_VERBOSE=1. console.error stays on so real errors show.
if (process.env.TEST_VERBOSE !== '1') {
  const noop = () => {};
  global.console = { ...console, log: noop, info: noop, warn: noop, error: console.error };
}

// No afterEach here: Jest globals belong in test files. `clearMocks: true` in
// package.json handles call-history reset.