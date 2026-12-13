#include <string>
#include <utility>
#include <vector>

struct Order {
    std::string customer;
    std::string item;
    long long quantity;
};

// The k highest-spending customers as (customer, total). Orders are
// {customer, item, quantity} rows; prices map item -> unit price. An
// order for an item with no price row is dropped. Sort by total
// descending, ties alphabetically.
std::vector<std::pair<std::string, long long>> top_customers(
    const std::vector<Order>& orders,
    const std::vector<std::pair<std::string, long long>>& prices,
    int k) {
    // your code here
    return {};
}
