// src/domains/pharmacy/orders/order-contact.js
//
// Doc 2 §3.3 / P-D3. Base order reads are masked for every role that lacks
// orders.contact.reveal. STAFF and TECHNICIAN see a phone like 0803***4567
// and the area of an address, never the full value. The reveal endpoint
// (routes/pharmacy.js) is the only path that returns full contact, and it
// writes ORDER_CONTACT_REVEALED so the activity feed and contact_harvesting
// can see it.

'use strict';

function maskPhone(phone) {
  if (!phone) return phone;
  const digits = String(phone).replace(/\D/g, '');
  if (digits.length < 7) return '***';
  return `${digits.slice(0, 4)}***${digits.slice(-4)}`;
}

function maskEmail(email) {
  if (!email) return email;
  const s = String(email);
  const at = s.indexOf('@');
  if (at <= 0) return '***';
  const local = s.slice(0, at);
  const domain = s.slice(at + 1);
  const shown = local.slice(0, Math.min(2, local.length));
  return `${shown}***@${domain}`;
}

// Keep the street-agnostic tail (e.g. "Ikeja, Lagos") and drop the house
// number / street line. Nigerian addresses are free text, so this is a
// best-effort split on the first comma; if there is no comma, keep only the
// last two whitespace-separated tokens.
function maskAddress(address) {
  if (!address) return address;
  const s = String(address);
  const comma = s.indexOf(',');
  if (comma > 0) return `***${s.slice(comma)}`;
  const parts = s.trim().split(/\s+/);
  if (parts.length <= 2) return '***';
  return `*** ${parts.slice(-2).join(' ')}`;
}

const MASKABLE = {
  phone: maskPhone,
  email: maskEmail,
  address: maskAddress,
  userIdentifier: () => '***',
};

function maskOrderContact(order) {
  if (!order) return order;
  const out = { ...order };
  for (const [field, fn] of Object.entries(MASKABLE)) {
    if (out[field] != null) out[field] = fn(out[field]);
  }
  out.contactMasked = true;
  return out;
}

module.exports = { maskOrderContact, maskPhone, maskEmail, maskAddress };