import heapq


def build_order(pairs: list[list[str]]) -> list[str]:
    """A valid execution order for [step, depends_on] pairs (lexicographically smallest)."""
    if not pairs:
        return []
    steps = {step for step, _ in pairs}
    in_degree = {step: 0 for step in steps}
    dependents: dict[str, set[str]] = {step: set() for step in steps}

    for step, dep in pairs:
        if dep in steps and step not in dependents[dep]:
            dependents[dep].add(step)
            in_degree[step] += 1

    ready = [step for step, deg in in_degree.items() if deg == 0]
    heapq.heapify(ready)
    order: list[str] = []

    while ready:
        current = heapq.heappop(ready)
        order.append(current)
        for nxt in dependents[current]:
            in_degree[nxt] -= 1
            if in_degree[nxt] == 0:
                heapq.heappush(ready, nxt)

    return order if len(order) == len(steps) else []
