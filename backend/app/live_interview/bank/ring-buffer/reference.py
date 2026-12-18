class RingBuffer:
    """A fixed-capacity FIFO with O(1) push and pop."""

    def __init__(self, capacity: int) -> None:
        self._capacity = max(0, capacity)
        self._buf: list[str] = [""] * self._capacity
        self._head = 0
        self._tail = 0
        self._count = 0

    def push(self, item: str) -> bool:
        if self._count >= self._capacity:
            return False
        self._buf[self._tail] = item
        self._tail = (self._tail + 1) % self._capacity
        self._count += 1
        return True

    def pop(self) -> str:
        if self._count == 0:
            return ""
        item = self._buf[self._head]
        self._buf[self._head] = ""
        self._head = (self._head + 1) % self._capacity
        self._count -= 1
        return item

    def size(self) -> int:
        return self._count
