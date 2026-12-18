class EventBus {
  constructor() {
    this.nextId = 0;
    this.listeners = new Map();
  }

  subscribe(event, handler) {
    const id = this.nextId++;
    let bucket = this.listeners.get(event);
    if (!bucket) {
      bucket = new Map();
      this.listeners.set(event, bucket);
    }
    bucket.set(id, handler);

    return () => {
      const current = this.listeners.get(event);
      if (!current) return;
      current.delete(id);
      if (current.size === 0) {
        this.listeners.delete(event);
      }
    };
  }

  once(event, handler) {
    let off = () => {};
    off = this.subscribe(event, (payload) => {
      off();
      handler(payload);
    });
    return off;
  }

  emit(event, payload) {
    const bucket = this.listeners.get(event);
    if (!bucket || bucket.size === 0) return 0;
    const snapshot = Array.from(bucket.entries());
    let invoked = 0;
    for (const [id, handler] of snapshot) {
      const current = this.listeners.get(event);
      if (!current || !current.has(id)) continue;
      invoked += 1;
      try {
        handler(payload);
      } catch {
        // Isolate handler failures so remaining subscribers still run.
      }
    }
    return invoked;
  }
}

module.exports = EventBus;
