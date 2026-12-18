from collections import Counter
import heapq


class TopK:
    """Maintains the k most frequent items observed in a stream."""

    def __init__(self, k: int) -> None:
        self.k = k
        self._counts: Counter[str] = Counter()

    def observe(self, item: str) -> None:
        self._counts[item] += 1

    def top(self) -> list[str]:
        if self.k <= 0 or not self._counts:
            return []
        best = heapq.nsmallest(
            self.k,
            self._counts.items(),
            key=lambda pair: (-pair[1], pair[0]),
        )
        return [item for item, _ in best]
