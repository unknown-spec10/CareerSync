class TTLCache:
    """Fixed-capacity LRU cache where entries expire after their TTL."""

    def __init__(self, capacity: int) -> None:
        # your data structures here
        ...

    def put(self, key: str, value: str, ttl_seconds: float, now: float) -> None:
        # your code here
        ...

    def get(self, key: str, now: float) -> str:
        # an empty string means a miss
        # your code here
        return ""
