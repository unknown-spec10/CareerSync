from collections import deque


class RateLimiter:
    """Sliding-window rate limiter: at most 5 requests per client per 60s."""

    def __init__(self, limit: int = 5, window_sec: float = 60.0) -> None:
        self.limit = limit
        self.window_sec = window_sec
        self._clients: dict[str, deque[float]] = {}

    def allow(self, client_id: str, timestamp: float) -> bool:
        q = self._clients.get(client_id)
        cutoff = timestamp - self.window_sec
        if q is not None:
            while q and q[0] <= cutoff:
                q.popleft()
            if not q:
                del self._clients[client_id]
                q = None
        if q is not None and len(q) >= self.limit:
            return False
        if q is None:
            q = deque()
            self._clients[client_id] = q
        q.append(timestamp)
        return True
