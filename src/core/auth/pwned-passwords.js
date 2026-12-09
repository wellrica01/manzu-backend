/**
 * BREACHED-PASSWORD CHECK (Doc 3 4.3, A-03a)
 *
 * k-anonymity range lookup against the Have I Been Pwned "Pwned Passwords" API: only the
 * first five hex characters of the SHA-1 leave the server; the match is made locally.
 * `Add-Padding` makes every response a similar size, so the response length does not hint
 * at the prefix. SHA-1 is required by that API's protocol; it is not used for storage.
 *
 * Never throws and never blocks the owner during an outage: an unreachable service
 * returns { checked: false } and the policy then demands a strong score instead.
 */

const crypto = require('crypto');

const RANGE_URL = 'https://api.pwnedpasswords.com/range/';
const DEFAULT_TIMEOUT_MS = 2500;

function sha1Upper(value) {
  return crypto.createHash('sha1').update(String(value), 'utf8').digest('hex').toUpperCase();
}

function parseRange(body, suffix) {
  for (const line of String(body).split(/\r?\n/)) {
    const separator = line.indexOf(':');
    if (separator === -1) continue;
    if (line.slice(0, separator).trim().toUpperCase() !== suffix) continue;
    const count = parseInt(line.slice(separator + 1).trim(), 10) || 0;
    return count; // padded decoy rows carry a count of 0
  }
  return 0;
}

function createPwnedChecker({ fetchImpl = globalThis.fetch, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  return async function checkBreached(password) {
    if (typeof fetchImpl !== 'function') return { checked: false, breached: false, count: 0 };

    const hash = sha1Upper(password);
    const prefix = hash.slice(0, 5);
    const suffix = hash.slice(5);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    try {
      const response = await fetchImpl(RANGE_URL + prefix, {
        method: 'GET',
        headers: { 'Add-Padding': 'true', 'User-Agent': 'manzu-admin-password-check' },
        signal: controller.signal,
      });
      if (!response || !response.ok) return { checked: false, breached: false, count: 0 };
      const count = parseRange(await response.text(), suffix);
      return { checked: true, breached: count > 0, count };
    } catch (_) {
      return { checked: false, breached: false, count: 0 };
    } finally {
      clearTimeout(timer);
    }
  };
}

module.exports = { createPwnedChecker, sha1Upper, parseRange, RANGE_URL };
