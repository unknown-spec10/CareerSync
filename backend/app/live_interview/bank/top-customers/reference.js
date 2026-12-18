// topCustomers(orders, prices, k) -> the k highest-spending customers as [customer, total].
function topCustomers(orders, prices, k) {
  if (k <= 0 || !orders || orders.length === 0 || !prices) return [];
  const totals = new Map();
  for (const [customer, item, quantity] of orders) {
    if (!Object.prototype.hasOwnProperty.call(prices, item)) continue;
    totals.set(customer, (totals.get(customer) || 0) + quantity * prices[item]);
  }
  return Array.from(totals.entries())
    .sort((a, b) => (b[1] !== a[1] ? b[1] - a[1] : a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .slice(0, k);
}

module.exports = topCustomers;
