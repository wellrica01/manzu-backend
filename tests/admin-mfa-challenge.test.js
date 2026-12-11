process.env.JWT_SECRET_STEPUP = 'test-stepup-secret-0123456789abcdef-0123456789';
process.env.JWT_SECRET_ADMIN = 'test-admin-secret-0123456789abcdef-0123456789';
process.env.JWT_SECRET = 'test-legacy-secret-0123456789abcdef-0123456789';

const jwt = require('jsonwebtoken');
const challenge = require('../src/domains/auth/admin/admin-mfa-challenge');

describe('MFA challenge token (A-03d)', () => {
  test('signs a single-purpose five-minute token carrying the admin and tokenVersion', () => {
    const token = challenge.signChallenge({ adminId: 7, tokenVersion: 3 });
    const claims = challenge.verifyChallenge(token);
    expect(claims).toMatchObject({ adminId: 7, tv: 3, purpose: 'mfa_pending', iss: 'manzu', aud: 'admin-mfa-pending' });
    expect(claims.exp - claims.iat).toBe(300);
    expect(claims.jti).toBeTruthy();
    expect(challenge.TTL_SECONDS).toBe(300);
  });

  test('it can never be used as an admin access token (wrong secret and wrong audience)', () => {
    const token = challenge.signChallenge({ adminId: 7, tokenVersion: 0 });
    expect(() => jwt.verify(token, process.env.JWT_SECRET_ADMIN, { audience: 'admin' })).toThrow();
    expect(() => jwt.verify(token, process.env.JWT_SECRET)).toThrow();
  });

  test('an admin access token or a step-up token is not accepted as a challenge', () => {
    const access = jwt.sign({ adminId: 7, iss: 'manzu', aud: 'admin' }, process.env.JWT_SECRET_ADMIN, { expiresIn: '5m' });
    const stepUp = jwt.sign({ adminId: 7, scope: 'x', tier: 'T3' }, process.env.JWT_SECRET_STEPUP, { expiresIn: '5m', issuer: 'manzu', audience: 'admin-stepup' });
    const wrongPurpose = jwt.sign({ adminId: 7, purpose: 'other' }, process.env.JWT_SECRET_STEPUP, { expiresIn: '5m', issuer: 'manzu', audience: 'admin-mfa-pending' });
    for (const token of [access, stepUp, wrongPurpose]) {
      expect(() => challenge.verifyChallenge(token)).toThrow(expect.objectContaining({ status: 401, code: 'MFA_CHALLENGE_INVALID' }));
    }
  });

  test('expired, tampered and malformed tokens all give the same MFA_CHALLENGE_INVALID', () => {
    const expired = jwt.sign({ adminId: 7, purpose: 'mfa_pending', tv: 0 }, process.env.JWT_SECRET_STEPUP, { expiresIn: -10, issuer: 'manzu', audience: 'admin-mfa-pending' });
    const good = challenge.signChallenge({ adminId: 7, tokenVersion: 0 });
    const tampered = good.slice(0, -3) + (good.endsWith('AAA') ? 'BBB' : 'AAA');
    for (const token of [expired, tampered, '', 'a.b.c', undefined, null]) {
      expect(() => challenge.verifyChallenge(token)).toThrow(expect.objectContaining({ code: 'MFA_CHALLENGE_INVALID' }));
    }
  });
});
