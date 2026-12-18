class RateLimiter {
  // Rule: at most 5 requests per client in any 60-second sliding window.
  constructor(limit = 5, windowSec = 60) {
    this.limit = limit;
    this.windowSec = windowSec;
    this.clients = new Map();
  }

  allow(clientId, timestamp) {
    const cutoff = timestamp - this.windowSec;
    let entry = this.clients.get(clientId);
    if (entry) {
      while (entry.head < entry.timestamps.length && entry.timestamps[entry.head] <= cutoff) {
        entry.head += 1;
      }
      const active = entry.timestamps.length - entry.head;
      if (active === 0) {
        this.clients.delete(clientId);
        entry = null;
      } else if (entry.head > 16) {
        entry.timestamps = entry.timestamps.slice(entry.head);
        entry.head = 0;
      }
    }

    if (entry && entry.timestamps.length - entry.head >= this.limit) {
      return false;
    }

    if (!entry) {
      entry = { timestamps: [], head: 0 };
      this.clients.set(clientId, entry);
    }
    entry.timestamps.push(timestamp);
    return true;
  }
}

module.exports = RateLimiter;
