// tests/dashboard-recent-activity.test.js
// Recent Activity must tell a voided/refunded sale apart from a normal one.

jest.mock('../src/domains/pharmacy/dashboard/pharmacy-dashboard.repository', () => ({
  getDashboardMetrics: jest.fn(),
  getTopSellingMedications: jest.fn(),
  getRecentOrders: jest.fn(),
  getRecentSales: jest.fn(),
  getLowStockMedications: jest.fn(),
}));

const repository = require('../src/domains/pharmacy/dashboard/pharmacy-dashboard.repository');
const { getDashboardData } = require('../src/domains/pharmacy/dashboard/pharmacy-dashboard.service');

beforeEach(() => {
  jest.resetAllMocks();
  repository.getDashboardMetrics.mockResolvedValue({ ordersToday: 0, ordersYesterday: 0, posSalesToday: 0, posSalesYesterday: 0, revenueToday: 0, revenueYesterday: 0, posRevenueToday: 0, posRevenueYesterday: 0 });
  repository.getTopSellingMedications.mockResolvedValue([]);
  repository.getRecentOrders.mockResolvedValue([]);
  repository.getLowStockMedications.mockResolvedValue([]);
});

test('sale rows carry paymentMethod and the real saleStatus, and keep the legacy status', async () => {
  repository.getRecentSales.mockResolvedValue([
    { id: 1, total: 500, paymentMethod: 'transfer', status: 'VOIDED', createdAt: new Date('2026-12-11T10:00:00Z') },
    { id: 2, total: 300, paymentMethod: 'CASH', status: 'COMPLETED', createdAt: new Date('2026-12-11T09:00:00Z') },
  ]);
  const { recentActivity } = await getDashboardData(1);
  expect(recentActivity[0]).toMatchObject({ type: 'SALE', status: 'TRANSFER', paymentMethod: 'TRANSFER', saleStatus: 'VOIDED' });
  expect(recentActivity[1]).toMatchObject({ status: 'CASH', paymentMethod: 'CASH', saleStatus: 'COMPLETED' });
});

test('rows without a stored status are treated as completed', async () => {
  repository.getRecentSales.mockResolvedValue([{ id: 3, total: 1, paymentMethod: null, createdAt: new Date() }]);
  const { recentActivity } = await getDashboardData(1);
  expect(recentActivity[0]).toMatchObject({ status: 'PAID', paymentMethod: null, saleStatus: 'COMPLETED' });
});
