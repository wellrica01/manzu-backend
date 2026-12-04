'use strict';

const { maskPhone, maskEmail, maskAddress, maskOrderContact } = require('../src/domains/pharmacy/orders/order-contact');

test('maskPhone keeps first 4 and last 4', () => {
  expect(maskPhone('08031234567')).toBe('0803***4567');
  expect(maskPhone(null)).toBeNull();
});

test('maskEmail keeps 2 chars and the domain', () => {
  expect(maskEmail('ada@example.com')).toBe('ad***@example.com');
});

test('maskAddress drops the street', () => {
  expect(maskAddress('12 Allen Avenue, Ikeja, Lagos')).toBe('***, Ikeja, Lagos');
});

test('maskOrderContact masks all four fields and sets the flag', () => {
  const out = maskOrderContact({
    id: 1, phone: '08031234567', email: 'ada@example.com',
    address: '12 Allen Avenue, Ikeja, Lagos', userIdentifier: 'abc',
  });
  expect(out.phone).toBe('0803***4567');
  expect(out.email).toBe('ad***@example.com');
  expect(out.address).toBe('***, Ikeja, Lagos');
  expect(out.userIdentifier).toBe('***');
  expect(out.contactMasked).toBe(true);
  expect(out.id).toBe(1);
});