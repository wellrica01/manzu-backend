// src/domains/pharmacy/orders/order-capabilities.js
// P-01 / Doc 2 section 4.2: capability required by target status.
//
// The route's coarse gate (requireCapability('orders.progress') on
// PATCH /orders/:orderId) ensures a caller can mutate *some* order status.
// This helper decides which specific capability a given transition needs.
// Called by both updateOrderStatus and bulkUpdateOrderStatus so the two paths
// never drift.
//
// Rx rule: a DELIVERED/COMPLETED transition on an order with any
// prescription-required item requires BOTH orders.handover AND pos.sell.rx.
// The catalogue grants pos.sell.rx only to PHARMACIST and MANAGER, which is
// the Doc 2 wording ("PHARMACIST or MANAGER") expressed as a capability.

function requiredCapabilitiesFor(status, order) {
  if (status === 'PROCESSING' || status === 'SHIPPED' || status === 'READY_FOR_PICKUP') {
    return ['orders.progress'];
  }
  if (status === 'DELIVERED' || status === 'COMPLETED') {
    const items = Array.isArray(order && order.OrderItem) ? order.OrderItem : [];
    const hasRx = items.some(
      (it) => it
        && it.MedicationAvailability
        && it.MedicationAvailability.Medication
        && it.MedicationAvailability.Medication.prescriptionRequired === true
    );
    return hasRx ? ['orders.handover', 'pos.sell.rx'] : ['orders.handover'];
  }
  if (status === 'CANCELLED') {
    const paid = order && order.paymentStatus === 'PAID';
    return paid ? ['orders.cancel'] : ['orders.decline'];
  }
  return [];
}

module.exports = { requiredCapabilitiesFor };