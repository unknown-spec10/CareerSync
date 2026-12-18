from typing import Callable


class EventBus:
    """Ordered pub/sub with handler error isolation."""

    def __init__(self) -> None:
        self._next_id = 0
        self._listeners: dict[str, dict[int, Callable]] = {}

    def subscribe(self, event: str, handler: Callable) -> Callable[[], None]:
        sub_id = self._next_id
        self._next_id += 1
        bucket = self._listeners.setdefault(event, {})
        bucket[sub_id] = handler

        def unsubscribe() -> None:
            handlers = self._listeners.get(event)
            if handlers is None:
                return
            handlers.pop(sub_id, None)
            if not handlers:
                self._listeners.pop(event, None)

        return unsubscribe

    def once(self, event: str, handler: Callable) -> Callable[[], None]:
        unsubscribe: Callable[[], None] = lambda: None  # noqa: E731

        def wrapper(payload=None) -> None:
            unsubscribe()
            handler(payload)

        unsubscribe = self.subscribe(event, wrapper)
        return unsubscribe

    def emit(self, event: str, payload=None) -> int:
        handlers = self._listeners.get(event)
        if not handlers:
            return 0
        snapshot = list(handlers.items())
        invoked = 0
        for sub_id, handler in snapshot:
            if sub_id not in self._listeners.get(event, ()):
                continue
            invoked += 1
            try:
                handler(payload)
            except Exception:
                pass
        return invoked
