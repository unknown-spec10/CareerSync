from collections import OrderedDict
import heapq


class TTLCache:
    """Fixed-capacity LRU cache where entries expire after their TTL."""

    def __init__(self, capacity: int) -> None:
        self.capacity = capacity
        self._items: OrderedDict[str, tuple[str, float, int]] = OrderedDict()
        self._expiry_heap: list[tuple[float, int, str]] = []
        self._version = 0

    def _purge_expired(self, now: float) -> None:
        while self._expiry_heap and self._expiry_heap[0][0] <= now:
            _, ver, key = heapq.heappop(self._expiry_heap)
            entry = self._items.get(key)
            if entry is not None and entry[2] == ver:
                del self._items[key]

    def put(self, key: str, value: str, ttl_seconds: float, now: float) -> None:
        if self.capacity <= 0:
            return
        self._purge_expired(now)
        self._version += 1
        expires_at = now + ttl_seconds
        self._items[key] = (value, expires_at, self._version)
        self._items.move_to_end(key)
        heapq.heappush(self._expiry_heap, (expires_at, self._version, key))

        while len(self._items) > self.capacity:
            self._items.popitem(last=False)

        if len(self._expiry_heap) > self.capacity * 4:
            self._expiry_heap = [
                (exp, ver, k) for k, (_, exp, ver) in self._items.items()
            ]
            heapq.heapify(self._expiry_heap)

    def get(self, key: str, now: float) -> str:
        entry = self._items.get(key)
        if entry is None:
            return ""
        value, expires_at, _ = entry
        if now >= expires_at:
            del self._items[key]
            return ""
        self._items.move_to_end(key)
        return value
