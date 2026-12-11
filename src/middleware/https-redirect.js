// src/middleware/https-redirect.js
// Behind the production proxy, plain-HTTP requests are sent to the same URL over HTTPS.
//
// 308 (not 302): a 302 makes most clients retry a POST as a GET and drop the body, so a mobile app that
// ever reached the API over http:// would see its writes and uploads silently turn into reads. 308 keeps
// the method and the body.

function httpsRedirect(req, res, next) {
  if (req.header('x-forwarded-proto') !== 'https') {
    return res.redirect(308, `https://${req.header('host')}${req.url}`);
  }
  return next();
}

module.exports = { httpsRedirect };
