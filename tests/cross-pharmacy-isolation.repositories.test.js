'use strict';
process.env.NODE_ENV = 'test';

jest.mock('../src/core/database/prisma', () => ({
  order: { findFirst: jest.fn() },
  medicationAvailability: { findUnique: jest.fn() },
  pharmacyUser: { findFirst: jest.fn() },
  $queryRaw: jest.fn(),
}));
const prisma = require('../src/core/database/prisma');

const ordersRepo = require('../src/domains/pharmacy/orders/pharmacy-orders.repository');
const salesRepo = require('../src/domains/pharmacy/sales/pharmacy-sales.repository');
const medsRepo = require('../src/domains/pharmacy/medications/pharmacy-medications.repository');
const authRepo = require('../src/domains/auth/pharmacy/pharmacy-auth.repository');

const A = 100;      // caller's pharmacy
const WRONG = 101;  // negative control: a different caller
const B_ROW = 999;  // row owned by pharmacy B

const makeTx = () => ({
  sale: { findFirst: jest.fn().mockResolvedValue(null) },
  stockAdjustment: { findFirst: jest.fn().mockResolvedValue(null) },
  $queryRaw: jest.fn().mockResolvedValue([]),
});

const isNullish = (v) => v === null || v === undefined;
const flat = (mockFn) => JSON.stringify(mockFn.mock.calls);

beforeEach(() => {
  jest.clearAllMocks();
  prisma.order.findFirst.mockResolvedValue(null);
  prisma.medicationAvailability.findUnique.mockResolvedValue(null);
  prisma.pharmacyUser.findFirst.mockResolvedValue(null);
  prisma.$queryRaw.mockResolvedValue([]);
});

describe('V13 repository tenancy: scope lives in the query, B rows come back null', () => {
  test('findOrderById scopes via OrderItem.some.pharmacyId', async () => {
    const r = await ordersRepo.findOrderById(A, B_ROW);
    const { where } = prisma.order.findFirst.mock.calls[0][0];
    expect(where).toEqual(expect.objectContaining({
      id: B_ROW, OrderItem: { some: { pharmacyId: A } },
    }));
    expect(isNullish(r)).toBe(true);
    // negative control
    await ordersRepo.findOrderById(WRONG, B_ROW);
    expect(prisma.order.findFirst.mock.calls[1][0].where.OrderItem.some.pharmacyId).toBe(WRONG);
  });

  test('findOrderForUpdate scopes via OrderItem.some.pharmacyId', async () => {
    const r = await ordersRepo.findOrderForUpdate(B_ROW, A);
    expect(prisma.order.findFirst.mock.calls[0][0].where).toEqual(expect.objectContaining({
      id: B_ROW, OrderItem: { some: { pharmacyId: A } },
    }));
    expect(isNullish(r)).toBe(true);
    await ordersRepo.findOrderForUpdate(B_ROW, WRONG);
    expect(prisma.order.findFirst.mock.calls[1][0].where.OrderItem.some.pharmacyId).toBe(WRONG);
  });

  test('findSaleById scopes by { id, pharmacyId }', async () => {
    const tx = makeTx();
    const r = await salesRepo.findSaleById(tx, A, B_ROW);
    expect(tx.sale.findFirst.mock.calls[0][0].where).toEqual(
      expect.objectContaining({ id: B_ROW, pharmacyId: A }));
    expect(isNullish(r)).toBe(true);
    await salesRepo.findSaleById(tx, WRONG, B_ROW);
    expect(tx.sale.findFirst.mock.calls[1][0].where.pharmacyId).toBe(WRONG);
  });

  test('findSaleByIdempotencyKey scopes by pharmacyId + cashierId + key', async () => {
    const tx = makeTx();
    const r = await salesRepo.findSaleByIdempotencyKey(tx, A, 5, 'k1');
    expect(tx.sale.findFirst.mock.calls[0][0].where).toEqual(
      expect.objectContaining({ pharmacyId: A, cashierId: 5, idempotencyKey: 'k1' }));
    expect(isNullish(r)).toBe(true);
    await salesRepo.findSaleByIdempotencyKey(tx, WRONG, 5, 'k1');
    expect(tx.sale.findFirst.mock.calls[1][0].where.pharmacyId).toBe(WRONG);
  });

  test('findMedicationInInventory uses composite key medicationId_pharmacyId', async () => {
    const r = await medsRepo.findMedicationInInventory(B_ROW, A);
    expect(prisma.medicationAvailability.findUnique.mock.calls[0][0].where).toEqual({
      medicationId_pharmacyId: { medicationId: B_ROW, pharmacyId: A },
    });
    expect(isNullish(r)).toBe(true);
    await medsRepo.findMedicationInInventory(B_ROW, WRONG);
    expect(prisma.medicationAvailability.findUnique.mock.calls[1][0].where
      .medicationId_pharmacyId.pharmacyId).toBe(WRONG);
  });

  test('findInventoryRowForUpdate: raw SQL filters on pharmacyId and binds both ids', async () => {
    const tx = makeTx();
    const r = await medsRepo.findInventoryRowForUpdate(tx, A, B_ROW);
    expect(tx.$queryRaw).toHaveBeenCalledTimes(1);
    const dump = flat(tx.$queryRaw);
    expect(dump.toLowerCase()).toContain('pharmacyid');
    expect(dump).toContain(String(A));
    expect(dump).toContain(String(B_ROW));
    expect(isNullish(r)).toBe(true);
    // negative control: wrong pharmacy binds 101, never 100
    const tx2 = makeTx();
    await medsRepo.findInventoryRowForUpdate(tx2, WRONG, B_ROW);
    const dump2 = flat(tx2.$queryRaw);
    expect(dump2).toContain(String(WRONG));
    expect(dump2).not.toContain(String(A));
  });

  test('findPendingAdjustment scopes by { id, pharmacyId, status }', async () => {
    const tx = makeTx();
    const r = await medsRepo.findPendingAdjustment(tx, A, B_ROW);
    expect(tx.stockAdjustment.findFirst.mock.calls[0][0].where).toEqual(
      expect.objectContaining({ id: B_ROW, pharmacyId: A, status: expect.anything() }));
    expect(isNullish(r)).toBe(true);
    await medsRepo.findPendingAdjustment(tx, WRONG, B_ROW);
    expect(tx.stockAdjustment.findFirst.mock.calls[1][0].where.pharmacyId).toBe(WRONG);
  });

  test('findPharmacyUserByIdAndPharmacy scopes by { id, pharmacyId }', async () => {
    const r = await authRepo.findPharmacyUserByIdAndPharmacy(B_ROW, A);
    expect(prisma.pharmacyUser.findFirst.mock.calls[0][0].where).toEqual(
      expect.objectContaining({ id: B_ROW, pharmacyId: A }));
    expect(isNullish(r)).toBe(true);
    await authRepo.findPharmacyUserByIdAndPharmacy(B_ROW, WRONG);
    expect(prisma.pharmacyUser.findFirst.mock.calls[1][0].where.pharmacyId).toBe(WRONG);
  });
});