## Pub/Sub Event Bus with Error Isolation

Implement the message bus a UI framework runs on.

**Interface:** `EventBus`, `subscribe(event, handler) -> unsubscribe`,
`once(event, handler) -> unsubscribe`, `emit(event, payload) -> int`

Rules:
1. Handlers for an event run in **subscription order**.
2. A handler that raises must not stop the handlers after it, and `emit`
   itself must never raise — isolate the failure and keep delivering.
3. `emit` returns how many handlers were invoked for that event.
4. The unsubscribe callable removes exactly that handler; calling it more
   than once is safe, and an unsubscribed handler is never invoked again.
5. `once(event, handler)` behaves like `subscribe`, except the handler is
   removed after its first invocation.
6. Emitting an event nobody subscribed to returns 0.

Follow-up (be ready to discuss): re-entrancy (a handler subscribing or
emitting mid-delivery), leaks from never-unsubscribed handlers, and where
the boundary between the bus and application state belongs.
