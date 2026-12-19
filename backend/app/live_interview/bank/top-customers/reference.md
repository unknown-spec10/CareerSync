---
time_complexity: O(P + O + C log C)
space_complexity: O(P + C)
summary: Index item prices in a hash map, perform an inner hash-join over orders accumulating `quantity * price` per customer (dropping unknown items), and rank by total descending then customer ascending.
edge_cases: Orders for items missing from `prices` are dropped completely (customers with only unknown items never appear); empty orders or `k <= 0` return `[]`; ties break alphabetically ascending.
---

## Approach & Intuition

This is the in-memory equivalent of `INNER JOIN` + `GROUP BY customer` + `ORDER BY total DESC, customer ASC LIMIT k`:

1. Build a hash map `price_by_item` from `prices` (in Python/JS it is already a dict/object; in C++ convert the vector of pairs into an `unordered_map`).
2. Scan `orders`: for each `(customer, item, quantity)`, check if `item` exists in `price_by_item`. If not, skip it. Otherwise add `quantity * price_by_item[item]` to `totals[customer]`.
3. Sort `(customer, total)` entries by `(-total, customer)` (or `partial_sort` / bounded heap for top `k`) and return the first `k` pairs.

## Complexity Analysis

- **Time complexity:** `O(P + O + C log C)` where `P` is the number of price entries, `O` is the number of orders, and `C` is the number of matched customers (`O(P + O + C log k)` with `partial_sort` / heap).
- **Space complexity:** `O(P + C)` for the price index and per-customer revenue map.

## Key Edge Cases & Follow-ups

- **Join miss vs. zero spend:** Never initialize `totals[customer] = 0` before checking whether `item` is priced; otherwise customers with only unpriced orders would leak into the result.
- **SQL equivalent:** `SELECT o.customer, SUM(o.quantity * p.price) AS total FROM orders o JOIN prices p ON o.item = p.item GROUP BY o.customer ORDER BY total DESC, o.customer ASC LIMIT :k`. An index on `prices(item)` accelerates the join.
