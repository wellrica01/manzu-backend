const totp = require('../src/core/auth/totp');

// RFC 6238 Appendix B (SHA-1): the shared secret is the ASCII string "12345678901234567890".
const RFC_SECRET = Buffer.from('12345678901234567890', 'ascii');
const RFC_SECRET_B32 = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
const RFC_VECTORS = [
  [59, '94287082'],
  [1111111109, '07081804'],
  [1111111111, '14050471'],
  [1234567890, '89005924'],
  [2000000000, '69279037'],
  [20000000000, '65353130'],
];

describe('TOTP primitives (RFC 6238 / RFC 4648)', () => {
  test.each(RFC_VECTORS)('RFC 6238 vector at T=%i is %s (8 digits)', (seconds, expected) => {
    expect(totp.hotp(RFC_SECRET, totp.stepAt(seconds * 1000), 8)).toBe(expected);
  });

  test('the 6-digit code is the last six digits of the 8-digit vector', () => {
    expect(totp.hotp(RFC_SECRET, totp.stepAt(59 * 1000), 6)).toBe('287082');
  });

  test('base32 matches the RFC 4648 vectors and round-trips', () => {
    const vectors = { f: 'MY', fo: 'MZXQ', foo: 'MZXW6', foob: 'MZXW6YQ', fooba: 'MZXW6YTB', foobar: 'MZXW6YTBOI' };
    for (const [plain, encoded] of Object.entries(vectors)) {
      expect(totp.base32Encode(Buffer.from(plain))).toBe(encoded);
      expect(totp.base32Decode(encoded).toString()).toBe(plain);
    }
    expect(totp.base32Encode(RFC_SECRET)).toBe(RFC_SECRET_B32);
    expect(totp.base32Decode('mzxw 6ytb-oi==').toString()).toBe('foobar');
    expect(() => totp.base32Decode('0189')).toThrow();
  });

  test('generateSecret is 160 bits (32 base32 chars) and different every time', () => {
    const a = totp.generateSecret();
    expect(a).toMatch(/^[A-Z2-7]{32}$/);
    expect(a).not.toBe(totp.generateSecret());
  });
});

describe('verifyTotp (A-03b)', () => {
  const now = 1234567890 * 1000;
  const step = totp.stepAt(now);
  const codeAt = (s) => totp.hotp(RFC_SECRET, s, 6);

  test('accepts the current step and returns it', () => {
    expect(totp.verifyTotp(RFC_SECRET_B32, codeAt(step), { now })).toEqual({ ok: true, step });
  });

  test('allows exactly one step of drift either side', () => {
    expect(totp.verifyTotp(RFC_SECRET_B32, codeAt(step - 1), { now })).toEqual({ ok: true, step: step - 1 });
    expect(totp.verifyTotp(RFC_SECRET_B32, codeAt(step + 1), { now })).toEqual({ ok: true, step: step + 1 });
    expect(totp.verifyTotp(RFC_SECRET_B32, codeAt(step - 2), { now })).toMatchObject({ ok: false, reason: 'INVALID' });
    expect(totp.verifyTotp(RFC_SECRET_B32, codeAt(step + 2), { now })).toMatchObject({ ok: false, reason: 'INVALID' });
  });

  test('replay: a step at or before lastStep is refused, a newer one is accepted', () => {
    const code = codeAt(step);
    expect(totp.verifyTotp(RFC_SECRET_B32, code, { now, lastStep: step })).toEqual({ ok: false, reason: 'REPLAYED' });
    expect(totp.verifyTotp(RFC_SECRET_B32, code, { now, lastStep: step + 5 })).toEqual({ ok: false, reason: 'REPLAYED' });
    expect(totp.verifyTotp(RFC_SECRET_B32, code, { now, lastStep: step - 1 })).toEqual({ ok: true, step });
    // using the previous step after the current one was accepted is also a replay
    expect(totp.verifyTotp(RFC_SECRET_B32, codeAt(step - 1), { now, lastStep: step })).toMatchObject({ ok: false, reason: 'REPLAYED' });
  });

  test('wrong codes and malformed input never verify', () => {
    const wrong = codeAt(step) === '000000' ? '000001' : '000000';
    expect(totp.verifyTotp(RFC_SECRET_B32, wrong, { now }).ok).toBe(false);
    for (const bad of [undefined, null, '', '12345', '1234567', 'abcdef', '12 34 5x', {}, []]) {
      expect(totp.verifyTotp(RFC_SECRET_B32, bad, { now })).toEqual({ ok: false, reason: 'MALFORMED' });
    }
  });

  test('spaces and a hyphen in the typed code are tolerated', () => {
    const code = codeAt(step);
    expect(totp.verifyTotp(RFC_SECRET_B32, code.slice(0, 3) + ' ' + code.slice(3), { now }).ok).toBe(true);
    expect(totp.verifyTotp(RFC_SECRET_B32, code.slice(0, 3) + '-' + code.slice(3), { now }).ok).toBe(true);
  });

  test('a code for a different secret does not verify', () => {
    const other = totp.generateSecret();
    expect(totp.verifyTotp(other, codeAt(step), { now }).ok).toBe(false);
  });

  test('otpauth URI carries issuer, account, secret and the standard parameters', () => {
    const uri = totp.buildOtpauthUri({ secret: 'ABC234', account: 'owner@manzu.ng', issuer: 'Manzu Admin' });
    expect(uri.startsWith('otpauth://totp/Manzu%20Admin:owner%40manzu.ng?')).toBe(true);
    const params = new URL(uri).searchParams;
    expect(params.get('secret')).toBe('ABC234');
    expect(params.get('issuer')).toBe('Manzu Admin');
    expect(params.get('algorithm')).toBe('SHA1');
    expect(params.get('digits')).toBe('6');
    expect(params.get('period')).toBe('30');
  });
});
