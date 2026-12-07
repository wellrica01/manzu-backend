const fs = require('fs');
const repo = require('../src/domains/auth/pharmacy/pharmacy-session.repository');
const src = fs.readFileSync(require.resolve('../src/domains/pharmacy/devices/devices.service'), 'utf8');
const used = [...new Set([...src.matchAll(/\brepo\.(\w+)\(/g)].map((m) => m[1]))];
test.each(used)('repo.%s exists in the real repository', (name) => {
  expect(typeof repo[name]).toBe('function');
});