// src/core/authz/self-service-route.js
// selfService(reason) - policy tag for routes that act on the CALLER'S OWN account (their
// security settings, their own step-up). They need a valid admin session but no role
// capability, because every admin may manage their own sign-in. The reason is required, and
// the route-policy test requires `authenticateAdmin` in the same chain, so this tag can never
// stand in for authentication.

function selfService(reason) {
  if (!reason || typeof reason !== 'string' || reason.trim().length < 8) {
    throw new TypeError('selfService(reason): reason is required and must be at least 8 characters');
  }
  const middleware = function selfServicePassthrough(req, res, next) {
    return next();
  };
  middleware.policy = Object.freeze({ type: 'self-service', reason });
  return middleware;
}

module.exports = { selfService };
