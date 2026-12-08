const { loginSchema, acceptInviteSchema } = require('../src/utils/adminValidation');

// The device label is cosmetic: an over-long one must be trimmed, never fail the login.
describe('deviceInfo never blocks authentication', () => {
  const long = 'INFINIX Infinix X6728B '.padEnd(200, 'x');

  it('login trims a long label to 120 chars', () => {
    const r = loginSchema.safeParse({ email: 'a@b.co', pin: '123456', deviceInfo: long });
    expect(r.success).toBe(true);
    expect(r.data.deviceInfo).toHaveLength(120);
  });

  it('login still works with no label', () => {
    expect(loginSchema.safeParse({ email: 'a@b.co', pin: '123456' }).success).toBe(true);
  });

  it('a bad PIN is still rejected', () => {
    expect(loginSchema.safeParse({ email: 'a@b.co', pin: '12', deviceInfo: 'x' }).success).toBe(false);
  });

  it('invite accept trims a long label too', () => {
    const r = acceptInviteSchema.safeParse({ email: 'a@b.co', code: 'ABCDEFGH', pin: '123456', deviceInfo: long });
    expect(r.success).toBe(true);
    expect(r.data.deviceInfo).toHaveLength(120);
  });
});