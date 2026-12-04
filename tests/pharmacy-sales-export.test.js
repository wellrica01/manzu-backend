// tests/pharmacy-sales-export.test.js
// V2 (Doc 2 section 4.1 / section 6.2, SEC-23): prove the export is
// capability-shaped, capped, watermarked, and immune to CSV formula
// injection. Mocks Prisma; no DB.

process.env.JWT_SECRET = 'test-secret-0123456789abcdef0123456789abcdef-OK';

const mockPrisma = {
  sale: { findMany: jest.fn() },
  pharmacy: { findUnique: jest.fn() },
};
jest.mock('../src/core/database/prisma', () => mockPrisma);

jest.mock('../src/utils/audit-logger', () => ({
  createAuditLog: jest.fn().mockResolvedValue(undefined),
}));
jest.mock('../src/domains/pharmacy/settings/settings.service', () => ({
  getSettings: jest.fn().mockResolvedValue({ discountCapPct: 0 }),
}));

const service = require('../src/domains/pharmacy/sales/pharmacy-sales.service');

function sale(overrides = {}) {
  return {
    id: 1,
    createdAt: new Date('2026-01-15T10:00:00Z'),
    total: 250,
    paymentMethod: 'CASH',
    items: [{ quantity: 2 }],
    ...overrides,
  };
}

beforeEach(() => {
  jest.clearAllMocks();
});

describe('exportSalesCsv (V2)', () => {
  test('watermark + header + one row, filename-friendly', async () => {
    mockPrisma.sale.findMany.mockResolvedValue([sale()]);
    const result = await service.exportSalesCsv(7, {});
    expect(result.rowCount).toBe(1);
    expect(result.truncated).toBe(false);
    expect(result.pharmacyId).toBe(7);
    const lines = result.csv.split('\n');
    expect(lines[0]).toMatch(/^# Manzu confidential export - pharmacy 7/);
    expect(lines[1]).toContain('Transaction ID');
    expect(lines[2]).toContain('CASH');
  });

  test('SEC-23: a paymentMethod starting with "=" is prefixed with a quote', async () => {
    mockPrisma.sale.findMany.mockResolvedValue([
      sale({ paymentMethod: "=cmd|'/c calc'!A0" }),
    ]);
    const result = await service.exportSalesCsv(7, {});
    const body = result.csv.split('\n').slice(2).join('\n');
    // The cell is quoted (contains comma? no; contains quote? the value has
    // single-quotes, which are fine). What matters: it must NOT begin with '='.
    expect(body).not.toMatch(/(^|,)=cmd/);
    // It must begin with a single-quote escape.
    expect(body).toContain("'=cmd");
  });

  test('SEC-23: + - @ TAB CR at the start of a cell are all escaped', async () => {
    const candidates = ['+1', '-1', '@SUM(A1)', '\tX', '\rY'];
    for (const pm of candidates) {
      mockPrisma.sale.findMany.mockResolvedValue([sale({ paymentMethod: pm })]);
      const result = await service.exportSalesCsv(7, {});
      const body = result.csv.split('\n').slice(2).join('\n');
      expect(body).toContain(`'${pm.charAt(0)}`);
    }
  });

  test('row cap: 10001 rows are truncated to 10000 and flagged', async () => {
    const many = Array.from({ length: 10001 }, (_, i) => sale({ id: i + 1 }));
    mockPrisma.sale.findMany.mockResolvedValue(many);
    const result = await service.exportSalesCsv(7, {});
    expect(result.rowCount).toBe(10000);
    expect(result.truncated).toBe(true);
    expect(result.csv.split('\n')[0]).toContain('(truncated)');
    expect(mockPrisma.sale.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ take: 10001 })
    );
  });

  test('non-array items do not crash the export', async () => {
    mockPrisma.sale.findMany.mockResolvedValue([sale({ items: null })]);
    const result = await service.exportSalesCsv(7, {});
    expect(result.rowCount).toBe(1);
    expect(result.csv.split('\n')[2]).toMatch(/^1,/);  // id 1, 0 items
  });
});