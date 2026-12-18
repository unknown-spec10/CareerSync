import heapq


class MedianStream:
    """Maintains the running median using a lower max-heap and upper min-heap."""

    def __init__(self) -> None:
        self._low: list[int] = []   # max-heap stored as negated values
        self._high: list[int] = []  # min-heap

    def observe(self, value: int) -> None:
        heapq.heappush(self._low, -value)
        heapq.heappush(self._high, -heapq.heappop(self._low))
        if len(self._high) > len(self._low):
            heapq.heappush(self._low, -heapq.heappop(self._high))

    def median(self) -> float:
        if not self._low:
            return 0.0
        if len(self._low) > len(self._high):
            return float(-self._low[0])
        return (-self._low[0] + self._high[0]) / 2.0
