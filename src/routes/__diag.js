const express = require('express');
const crypto = require('crypto');
const router = express.Router();

router.get('/pepper-digest', (req, res) => {
  const p = process.env.ADMIN_TOKEN_PEPPER || '';
  res.json({
    len: p.length,
    sha: crypto.createHmac('sha256', p).update('diag').digest('base64url').slice(0, 16),
  });
});

module.exports = router;