// tests/https-redirect.test.js
const express = require('express');
const request = require('supertest');
const { httpsRedirect } = require('../src/middleware/https-redirect');

const app = express();
app.use(httpsRedirect);
app.all('/api/x', (_req, res) => res.json({ ok: true }));

test('plain HTTP is redirected with 308 so a POST keeps its method and body', async () => {
  const r = await request(app).post('/api/x?a=1').set('Host', 'api.example.com').redirects(0).send({ n: 1 });
  expect(r.status).toBe(308);
  expect(r.headers.location).toBe('https://api.example.com/api/x?a=1');
});

test('requests the proxy marked as https pass straight through', async () => {
  const r = await request(app).post('/api/x').set('X-Forwarded-Proto', 'https').send({ n: 1 });
  expect(r.status).toBe(200);
});
