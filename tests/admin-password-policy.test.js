const { createPasswordPolicy, PasswordPolicyError, contextTerms, containsContext } = require('../src/core/auth/admin-password-policy');

const clean = async () => ({ checked: true, breached: false, count: 0 });
const outage = async () => ({ checked: false, breached: false, count: 0 });
const strength = (score, extra = {}) => jest.fn(async () => ({ score, warning: '', suggestions: [], ...extra }));
const ctx = { email: 'owner@manzu.ng', name: 'Yusuf Abdullahi' };
const PW = 'Tr1cky-Unrelated-Phrase-77';

const reasonOf = async (promise) => promise.then(() => null, (e) => e);

describe('admin password policy (A-03a)', () => {
  test('an acceptable password returns score and breach status', async () => {
    const policy = createPasswordPolicy({ estimate: strength(4), checkBreached: clean });
    expect(await policy.evaluatePassword(PW, ctx)).toEqual({ score: 4, breachChecked: true, needsRecheck: false });
  });

  test('shorter than 12 characters is refused before any estimator or network work', async () => {
    const estimate = strength(4);
    const checkBreached = jest.fn(clean);
    const error = await reasonOf(createPasswordPolicy({ estimate, checkBreached }).evaluatePassword('short-pw-1', ctx));
    expect(error).toBeInstanceOf(PasswordPolicyError);
    expect(error).toMatchObject({ status: 400, code: 'PASSWORD_REJECTED', reason: 'TOO_SHORT' });
    expect(estimate).not.toHaveBeenCalled();
    expect(checkBreached).not.toHaveBeenCalled();
  });

  test('over 128 characters and non-strings are refused', async () => {
    const policy = createPasswordPolicy({ estimate: strength(4), checkBreached: clean });
    expect((await reasonOf(policy.evaluatePassword('a'.repeat(129), ctx))).reason).toBe('TOO_LONG');
    expect((await reasonOf(policy.evaluatePassword(undefined, ctx))).reason).toBe('NOT_A_STRING');
    expect((await reasonOf(policy.evaluatePassword(123456789012, ctx))).reason).toBe('NOT_A_STRING');
  });

  test('a score below 3 is TOO_WEAK and carries the estimator feedback', async () => {
    const policy = createPasswordPolicy({ estimate: strength(2, { warning: 'Too common.', suggestions: ['Add a word'] }), checkBreached: clean });
    const error = await reasonOf(policy.evaluatePassword(PW, ctx));
    expect(error).toMatchObject({ reason: 'TOO_WEAK', message: 'Too common.', suggestions: ['Add a word'] });
  });

  test('a breached password is refused even with a perfect score', async () => {
    const policy = createPasswordPolicy({ estimate: strength(4), checkBreached: async () => ({ checked: true, breached: true, count: 5 }) });
    expect((await reasonOf(policy.evaluatePassword(PW, ctx))).reason).toBe('BREACHED');
  });

  test('outage: a strong score (4) is accepted and the account is flagged for a re-check', async () => {
    const policy = createPasswordPolicy({ estimate: strength(4), checkBreached: outage });
    expect(await policy.evaluatePassword(PW, ctx)).toEqual({ score: 4, breachChecked: false, needsRecheck: true });
  });

  test('outage: a merely adequate score (3) is refused', async () => {
    const policy = createPasswordPolicy({ estimate: strength(3), checkBreached: outage });
    expect((await reasonOf(policy.evaluatePassword(PW, ctx))).reason).toBe('TOO_WEAK');
  });

  test('personal information is refused regardless of estimator score', async () => {
    const policy = createPasswordPolicy({ estimate: strength(4), checkBreached: clean });
    for (const pw of ['Owner!Manzu-2026-xx', 'My-Yusuf-Rocks-9921', 'Abdullahi#Strong#1', 'Gr8-Admin-Passphrase!', 'xx-P@ssw0rd-Long-Enough', 'Ow n3r-hello-world-88']) {
      const error = await reasonOf(policy.evaluatePassword(pw, ctx));
      expect(error && error.reason).toBe('CONTAINS_PERSONAL_INFO');
    }
  });

  test('leetspeak and separators do not defeat the context check', () => {
    expect(containsContext('0w.n3r-and-more', ['owner'])).toBe(true);
    expect(containsContext('M@nzu_2026', ['manzu'])).toBe(true);
    expect(containsContext('Xk9-Lp2-Qw7-Zr4-Tm8', ['owner', 'manzu'])).toBe(false);
  });

  test('contextTerms ignores very short names and email names', () => {
    expect(contextTerms({ email: 'ab@x.ng', name: 'Al Bo' }).sort()).toEqual(['admin', 'manzu', 'password', 'pharmacy', 'wellrica'].sort());
    expect(contextTerms(ctx)).toEqual(expect.arrayContaining(['owner', 'yusuf', 'abdullahi', 'manzu']));
  });

  test('the estimator receives the context terms as user inputs', async () => {
    const estimate = strength(4);
    await createPasswordPolicy({ estimate, checkBreached: clean }).evaluatePassword(PW, ctx);
    expect(estimate.mock.calls[0][1]).toEqual(expect.arrayContaining(['owner', 'yusuf']));
  });
});

describe('real estimator wiring (zxcvbn-ts)', () => {
  const { estimate } = require('../src/core/auth/password-strength');
  const policy = createPasswordPolicy({ estimate, checkBreached: clean });

  test('common passwords are weak', async () => {
    for (const pw of ['qwertyuiop12', 'iloveyou12345', 'letmein123456']) {
      expect((await reasonOf(policy.evaluatePassword(pw, ctx))).reason).toBe('TOO_WEAK');
    }
  });

  test('"password" is refused as a product word before the estimator even runs', async () => {
    expect((await reasonOf(policy.evaluatePassword('password1234', ctx))).reason).toBe('CONTAINS_PERSONAL_INFO');
  });

  test('a random passphrase and a random string pass', async () => {
    await expect(policy.evaluatePassword('correct horse battery staple', ctx)).resolves.toMatchObject({ score: 4 });
    await expect(policy.evaluatePassword('Xk9#mQ2vLp8wZr4T', ctx)).resolves.toMatchObject({ score: 4 });
  });
});
