/**
 * ADMIN PASSWORD POLICY (Doc 3 4.3, A-03a)
 *
 *  - 12 to 128 characters (the cap only bounds the estimator's CPU; hashing has no limit)
 *  - must not contain the person's email name, their name, or the product's own words
 *    (the estimator alone scores "Manzu2026!admin" as strong)
 *  - strength estimate: score >= 3 of 4
 *  - not in a known breach (k-anonymity range lookup)
 *  - breach service unreachable: accept only score 4 and flag the account for a re-check
 *    at the next login; never block the owner during an outage
 *
 * Dependencies are injected so every branch is unit-testable. Throws PasswordPolicyError
 * (status 400, code PASSWORD_REJECTED, specific `reason`) and returns
 * { score, breachChecked, needsRecheck } when the password is acceptable.
 */

const MIN_LENGTH = 12;
const MAX_LENGTH = 128;
const MIN_SCORE = 3;
const STRONG_SCORE = 4;
const PRODUCT_TERMS = ['manzu', 'admin', 'password', 'pharmacy', 'wellrica'];

class PasswordPolicyError extends Error {
  constructor(reason, message, suggestions) {
    super(message);
    this.name = 'PasswordPolicyError';
    this.status = 400;
    this.code = 'PASSWORD_REJECTED';
    this.reason = reason;
    if (suggestions && suggestions.length) this.suggestions = suggestions;
  }
}

// Two readings of "1", because it stands for both "l" and "i" in leetspeak.
function variantsOf(value) {
  const base = String(value).toLowerCase().replace(/0/g, 'o').replace(/3/g, 'e').replace(/4/g, 'a')
    .replace(/5/g, 's').replace(/7/g, 't').replace(/@/g, 'a').replace(/\$/g, 's');
  const strip = (s) => s.replace(/[^a-z0-9]/g, '');
  return [strip(base.replace(/1/g, 'l')), strip(base.replace(/1/g, 'i'))];
}

function contextTerms({ email, name } = {}) {
  const terms = new Set(PRODUCT_TERMS);
  const local = String(email || '').split('@')[0].toLowerCase().replace(/[^a-z0-9]/g, '');
  if (local.length >= 4) terms.add(local);
  for (const token of String(name || '').toLowerCase().split(/[^a-z]+/)) {
    if (token.length >= 4) terms.add(token);
  }
  return [...terms];
}

function containsContext(password, terms) {
  const variants = variantsOf(password);
  return terms.some((term) => variants.some((variant) => variant.includes(term)));
}

function createPasswordPolicy({ estimate, checkBreached }) {
  async function evaluatePassword(password, context = {}) {
    if (typeof password !== 'string') throw new PasswordPolicyError('NOT_A_STRING', 'Password is required.');
    if (password.length < MIN_LENGTH) {
      throw new PasswordPolicyError('TOO_SHORT', 'Password must be at least ' + MIN_LENGTH + ' characters.');
    }
    if (password.length > MAX_LENGTH) {
      throw new PasswordPolicyError('TOO_LONG', 'Password must be at most ' + MAX_LENGTH + ' characters.');
    }

    const terms = contextTerms(context);
    if (containsContext(password, terms)) {
      throw new PasswordPolicyError('CONTAINS_PERSONAL_INFO', 'Password must not contain your name, your email, or the words "manzu", "admin" or "password".');
    }

    const strength = await estimate(password, terms);
    if (strength.score < MIN_SCORE) {
      throw new PasswordPolicyError('TOO_WEAK', strength.warning || 'That password is too easy to guess.', strength.suggestions);
    }

    const breach = await checkBreached(password);
    if (breach.checked && breach.breached) {
      throw new PasswordPolicyError('BREACHED', 'That password has appeared in a known data breach. Choose a different one.');
    }
    if (!breach.checked && strength.score < STRONG_SCORE) {
      throw new PasswordPolicyError('TOO_WEAK', 'The breach check is unavailable right now, so only a very strong password is accepted. Make it longer or less predictable.', strength.suggestions);
    }

    return { score: strength.score, breachChecked: breach.checked, needsRecheck: !breach.checked };
  }

  return { evaluatePassword };
}

// Real wiring. Required lazily so unit tests of the factory never load the dictionaries.
let defaultPolicy = null;
function getDefaultPolicy() {
  if (!defaultPolicy) {
    const { estimate } = require('./password-strength');
    const { createPwnedChecker } = require('./pwned-passwords');
    defaultPolicy = createPasswordPolicy({ estimate, checkBreached: createPwnedChecker() });
  }
  return defaultPolicy;
}

module.exports = {
  MIN_LENGTH,
  MAX_LENGTH,
  PasswordPolicyError,
  createPasswordPolicy,
  evaluatePassword: (password, context) => getDefaultPolicy().evaluatePassword(password, context),
  contextTerms,
  containsContext,
};
