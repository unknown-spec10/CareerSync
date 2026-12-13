## Top Customers by Revenue

The report behind a sales dashboard: join orders to a price list and rank
customers by spend.

**Interface:** `top_customers(orders, prices, k) -> list of (customer, total)`

`orders` is a list of `[customer, item, quantity]` rows; `prices` maps item
to unit price.

Rules:
1. A customer's total is the sum of `quantity * unit price` over their rows.
2. An order for an item with **no price row** is a join miss: drop it. A
   customer seen only in dropped rows never appears in the output.
3. Sort by total descending, ties alphabetically (customer ascending) — one
   deterministic order.
4. `k` caps the list; fewer than `k` customers returns all of them.

Follow-up (be ready to discuss): why the SQL you would write is
`GROUP BY` + `LEFT JOIN` + `ORDER BY`, what an index on the join key buys,
and where pagination belongs.
