// src/domains/pharmacy/sales/payment-methods.js
// The payment methods a sale can be recorded with. Sale.paymentMethod is a plain String column, so this
// list is the only thing keeping typos and junk out of the sales data and the cash/card/transfer stats.
// Shift close reconciles CASH only, so a stray value would also silently drop out of the cash count.

const PAYMENT_METHODS = Object.freeze(['CASH', 'CARD', 'TRANSFER']);

// Returns the canonical upper-case method, or null when the input is not an allowed method.
function normalizePaymentMethod(input) {
  if (typeof input !== 'string') return null;
  const method = input.trim().toUpperCase();
  return PAYMENT_METHODS.includes(method) ? method : null;
}

module.exports = { PAYMENT_METHODS, normalizePaymentMethod };
