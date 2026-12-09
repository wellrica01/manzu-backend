const { createPwnedChecker, sha1Upper, parseRange } = require('../src/core/auth/pwned-passwords');

// SHA-1("password") = 5BAA61E4C9B93F3F0682250B6CF8331B7EE68FD8
const PREFIX = '5BAA6';
const SUFFIX = '1E4C9B93F3F0682250B6CF8331B7EE68FD8';

const ok = (text) => ({ ok: true, text: async () => text });

describe('pwned-passwords range lookup (A-03a)', () => {
  test('sends only the first five hash characters and asks for padding', async () => {
    const fetchImpl = jest.fn(async () => ok('0018A45C4D1DEF81644B54AB7F969B88D65:3\r\n' + SUFFIX + ':9545824'));
    const check = createPwnedChecker({ fetchImpl });
    const result = await check('password');
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, options] = fetchImpl.mock.calls[0];
    expect(url).toBe('https://api.pwnedpasswords.com/range/' + PREFIX);
    expect(url).not.toContain(SUFFIX);
    expect(new URL(url).pathname).toBe('/range/' + PREFIX);
    expect(options.headers['Add-Padding']).toBe('true');
    expect(result).toEqual({ checked: true, breached: true, count: 9545824 });
  });

  test('a suffix that is absent is clean', async () => {
    const check = createPwnedChecker({ fetchImpl: async () => ok('0018A45C4D1DEF81644B54AB7F969B88D65:3') });
    expect(await check('password')).toEqual({ checked: true, breached: false, count: 0 });
  });

  test('padded decoy rows (count 0) are not a breach', async () => {
    const check = createPwnedChecker({ fetchImpl: async () => ok(SUFFIX + ':0') });
    expect((await check('password')).breached).toBe(false);
  });

  test('a non-200, a network error and a timeout all return checked:false and never throw', async () => {
    const non200 = createPwnedChecker({ fetchImpl: async () => ({ ok: false, status: 503, text: async () => '' }) });
    const network = createPwnedChecker({ fetchImpl: async () => { throw new Error('ENOTFOUND'); } });
    const hang = createPwnedChecker({
      timeoutMs: 20,
      fetchImpl: (url, { signal }) => new Promise((resolve, reject) => signal.addEventListener('abort', () => reject(new Error('aborted')))),
    });
    for (const check of [non200, network, hang]) {
      expect(await check('password')).toEqual({ checked: false, breached: false, count: 0 });
    }
  });

  test('no fetch implementation available is an outage, not a crash', async () => {
    expect(await createPwnedChecker({ fetchImpl: null })('password')).toEqual({ checked: false, breached: false, count: 0 });
  });

  test('helpers', () => {
    expect(sha1Upper('password')).toBe(PREFIX + SUFFIX);
    expect(parseRange('garbage\nABC:12', 'ABC')).toBe(12);
    expect(parseRange('', 'ABC')).toBe(0);
  });
});
