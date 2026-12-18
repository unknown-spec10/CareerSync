#include <algorithm>
#include <string>
#include <unordered_map>
#include <utility>
#include <vector>

struct Order {
    std::string customer;
    std::string item;
    long long quantity;
};

// The k highest-spending customers as (customer, total).
std::vector<std::pair<std::string, long long>> top_customers(
    const std::vector<Order>& orders,
    const std::vector<std::pair<std::string, long long>>& prices,
    int k) {
    if (k <= 0 || orders.empty() || prices.empty()) return {};

    std::unordered_map<std::string, long long> price_map;
    price_map.reserve(prices.size());
    for (const auto& p : prices) {
        price_map[p.first] = p.second;
    }

    std::unordered_map<std::string, long long> totals;
    for (const auto& order : orders) {
        auto it = price_map.find(order.item);
        if (it == price_map.end()) continue;
        totals[order.customer] += order.quantity * it->second;
    }

    std::vector<std::pair<std::string, long long>> ranked(totals.begin(), totals.end());
    const size_t limit = std::min(ranked.size(), static_cast<size_t>(k));
    std::partial_sort(
        ranked.begin(),
        ranked.begin() + static_cast<std::ptrdiff_t>(limit),
        ranked.end(),
        [](const auto& a, const auto& b) {
            if (a.second != b.second) return a.second > b.second;
            return a.first < b.first;
        });
    ranked.resize(limit);
    return ranked;
}
