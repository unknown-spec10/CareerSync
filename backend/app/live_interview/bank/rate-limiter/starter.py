from collections import defaultdict, deque


class RateLimiter:
    """allow(client_id, timestamp) -> True if the request is within limits."""

    def __init__(self) -> None:
        # your data structures here
        ...

    def allow(self, client_id: str, timestamp: float) -> bool:
        ...
