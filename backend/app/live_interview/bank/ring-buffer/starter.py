class RingBuffer:
    """A fixed-capacity FIFO with O(1) push and pop."""

    def __init__(self, capacity: int) -> None:
        # your data structures here
        ...

    def push(self, item: str) -> bool:
        # False when full: no overwrite, no silent drop
        # your code here
        return False

    def pop(self) -> str:
        # an empty string means empty
        # your code here
        return ""

    def size(self) -> int:
        # your code here
        return 0
