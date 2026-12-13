class TTLCache {
  // Fixed-capacity LRU cache where entries expire after their TTL.
  // get() returns "" for a miss; test values are never empty.
  constructor(capacity) {
    // your data structures here
  }

  put(key, value, ttlSeconds, now) {
    // your code here
  }

  get(key, now) {
    // your code here
    return "";
  }
}

module.exports = TTLCache;
