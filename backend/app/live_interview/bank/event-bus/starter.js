class EventBus {
  // Ordered pub/sub with handler error isolation. subscribe/once return an
  // idempotent unsubscribe function. emit runs handlers in subscription
  // order, never throws when a handler throws, and returns how many
  // handlers were invoked.
  subscribe(event, handler) {
    // your code here
  }

  once(event, handler) {
    // your code here
  }

  emit(event, payload) {
    // your code here
    return 0;
  }
}

module.exports = EventBus;
