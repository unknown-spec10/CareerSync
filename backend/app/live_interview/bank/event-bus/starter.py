from typing import Callable


class EventBus:
    """Ordered pub/sub with handler error isolation.

    subscribe/once return an idempotent unsubscribe callable. emit runs
    the event's handlers in subscription order, never raises when a
    handler raises, and returns how many handlers were invoked.
    """

    def subscribe(self, event: str, handler: Callable) -> Callable[[], None]:
        # your code here
        ...

    def once(self, event: str, handler: Callable) -> Callable[[], None]:
        # your code here
        ...

    def emit(self, event: str, payload=None) -> int:
        # your code here
        return 0
