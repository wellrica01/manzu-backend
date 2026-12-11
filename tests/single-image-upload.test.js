// tests/single-image-upload.test.js
// The logo upload middleware: good images pass, everything else is a clear 400 (never a 500).

const express = require('express');
const request = require('supertest');

const { singleImageUpload, EXT_BY_MIME } = require('../src/utils/single-image-upload');

const app = express();
app.use((req, _res, next) => { req.requestId = 'rid'; next(); });
app.post('/logo', singleImageUpload('logo'), (req, res) => res.json({ ok: true, type: req.file.mimetype, size: req.file.size }));
app.use((err, _req, res, _next) => res.status(500).json({ unhandled: err.message }));

const bytes = (n) => Buffer.alloc(n, 1);
const send = (buf, filename, contentType) => request(app).post('/logo').attach('logo', buf, { filename, contentType });

describe('singleImageUpload', () => {
  test.each([
    ['logo.jpg', 'image/jpeg'],
    ['logo.png', 'image/png'],
    ['logo.webp', 'image/webp'],
    ['IMG_0001.HEIC', 'image/jpeg'], // the name is not trusted; the type is
  ])('accepts %s (%s)', async (name, type) => {
    const r = await send(bytes(100), name, type);
    expect(r.status).toBe(200);
    expect(r.body.type).toBe(type);
  });

  test.each([
    ['logo.heic', 'image/heic'],
    ['logo.gif', 'image/gif'],
    ['doc.pdf', 'application/pdf'],
    ['notes.txt', 'text/plain'],
  ])('rejects %s (%s) with a 400 that names the allowed types', async (name, type) => {
    const r = await send(bytes(100), name, type);
    expect(r.status).toBe(400);
    expect(r.body.error).toBe('VALIDATION_ERROR');
    expect(r.body.message).toBe('Only JPG, PNG or WebP images are allowed.');
    expect(r.body.requestId).toBe('rid');
  });

  test('a file over 5 MB is a 400 saying how large it may be', async () => {
    const r = await send(bytes(5 * 1024 * 1024 + 1), 'big.jpg', 'image/jpeg');
    expect(r.status).toBe(400);
    expect(r.body.message).toMatch(/5 MB or smaller/);
  });

  test('the limit is exclusive: just under 5 MB is fine, exactly 5 MB is not', async () => {
    expect((await send(bytes(5 * 1024 * 1024 - 1), 'edge.jpg', 'image/jpeg')).status).toBe(200);
    expect((await send(bytes(5 * 1024 * 1024), 'edge.jpg', 'image/jpeg')).status).toBe(400);
  });

  test('two files, or the wrong field name, are a 400', async () => {
    const two = await request(app).post('/logo').attach('logo', bytes(10), { filename: 'a.jpg', contentType: 'image/jpeg' }).attach('logo', bytes(10), { filename: 'b.jpg', contentType: 'image/jpeg' });
    expect(two.status).toBe(400);
    const wrong = await request(app).post('/logo').attach('avatar', bytes(10), { filename: 'a.jpg', contentType: 'image/jpeg' });
    expect(wrong.status).toBe(400);
  });

  test('extension map only holds image types', () => {
    expect(Object.keys(EXT_BY_MIME).every((m) => m.startsWith('image/'))).toBe(true);
  });
});
