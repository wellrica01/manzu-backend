// tests/pharmacy-orders-capability.test.js
// P-01 / Doc 2 section 4.2: requiredCapabilitiesFor matrix.

const { requiredCapabilitiesFor } = require('../src/domains/pharmacy/orders/order-capabilities');

function order(overrides = {}) {
  return {
    paymentStatus: 'PAID',
    OrderItem: [],
    ...overrides,
  };
}

function rxOrder() {
  return order({
    OrderItem: [
      { MedicationAvailability: { Medication: { prescriptionRequired: true } } },
    ],
  });
}

describe('requiredCapabilitiesFor', () => {
  test('PROCESSING -> orders.progress', () => {
    expect(requiredCapabilitiesFor('PROCESSING', order())).toEqual(['orders.progress']);
  });

  test('SHIPPED -> orders.progress', () => {
    expect(requiredCapabilitiesFor('SHIPPED', order())).toEqual(['orders.progress']);
  });

  test('READY_FOR_PICKUP -> orders.progress', () => {
    expect(requiredCapabilitiesFor('READY_FOR_PICKUP', order())).toEqual(['orders.progress']);
  });

  test('DELIVERED on non-rx -> orders.handover', () => {
    expect(requiredCapabilitiesFor('DELIVERED', order())).toEqual(['orders.handover']);
  });

  test('DELIVERED on rx -> orders.handover + pos.sell.rx', () => {
    expect(requiredCapabilitiesFor('DELIVERED', rxOrder())).toEqual(['orders.handover', 'pos.sell.rx']);
  });

  test('COMPLETED on rx -> orders.handover + pos.sell.rx', () => {
    expect(requiredCapabilitiesFor('COMPLETED', rxOrder())).toEqual(['orders.handover', 'pos.sell.rx']);
  });

  test('CANCELLED on paid -> orders.cancel', () => {
    expect(requiredCapabilitiesFor('CANCELLED', order({ paymentStatus: 'PAID' }))).toEqual(['orders.cancel']);
  });

  test('CANCELLED on unpaid -> orders.decline', () => {
    expect(requiredCapabilitiesFor('CANCELLED', order({ paymentStatus: 'PENDING' }))).toEqual(['orders.decline']);
  });

  test('unknown status -> empty array', () => {
    expect(requiredCapabilitiesFor('CONFIRMED', order())).toEqual([]);
  });
});