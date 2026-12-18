from collections import defaultdict


def top_customers(orders: list[list], prices: dict, k: int) -> list[tuple[str, int]]:
    """The k highest-spending customers as (customer, total)."""
    if k <= 0 or not orders or not prices:
        return []
    totals: dict[str, int] = defaultdict(int)
    for customer, item, quantity in orders:
        if item not in prices:
            continue
        totals[customer] += quantity * prices[item]
    ranked = sorted(totals.items(), key=lambda pair: (-pair[1], pair[0]))
    return ranked[:k]
