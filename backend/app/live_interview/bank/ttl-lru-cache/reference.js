class ExpiryHeap {
  constructor() {
    this.data = [];
  }
  get size() {
    return this.data.length;
  }
  peek() {
    return this.data[0];
  }
  push(item) {
    const a = this.data;
    a.push(item);
    let i = a.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (a[p][0] <= a[i][0]) break;
      [a[p], a[i]] = [a[i], a[p]];
      i = p;
    }
  }
  pop() {
    const a = this.data;
    const top = a[0];
    const last = a.pop();
    if (a.length > 0) {
      a[0] = last;
      let i = 0;
      while (true) {
        const l = i * 2 + 1;
        const r = l + 1;
        let smallest = i;
        if (l < a.length && a[l][0] < a[smallest][0]) smallest = l;
        if (r < a.length && a[r][0] < a[smallest][0]) smallest = r;
        if (smallest === i) break;
        [a[i], a[smallest]] = [a[smallest], a[i]];
        i = smallest;
      }
    }
    return top;
  }
}

class TTLCache {
  constructor(capacity) {
    this.capacity = capacity;
    this.items = new Map();
    this.expiryHeap = new ExpiryHeap();
    this.version = 0;
  }

  _purgeExpired(now) {
    while (this.expiryHeap.size > 0 && this.expiryHeap.peek()[0] <= now) {
      const [, ver, key] = this.expiryHeap.pop();
      const entry = this.items.get(key);
      if (entry && entry.version === ver) {
        this.items.delete(key);
      }
    }
  }

  put(key, value, ttlSeconds, now) {
    if (this.capacity <= 0) return;
    this._purgeExpired(now);
    const ver = ++this.version;
    const expiresAt = now + ttlSeconds;
    if (this.items.has(key)) {
      this.items.delete(key);
    }
    this.items.set(key, { value, expiresAt, version: ver });
    this.expiryHeap.push([expiresAt, ver, key]);

    while (this.items.size > this.capacity) {
      const oldestKey = this.items.keys().next().value;
      this.items.delete(oldestKey);
    }

    if (this.expiryHeap.size > this.capacity * 4) {
      this.expiryHeap = new ExpiryHeap();
      for (const [k, entry] of this.items.entries()) {
        this.expiryHeap.push([entry.expiresAt, entry.version, k]);
      }
    }
  }

  get(key, now) {
    const entry = this.items.get(key);
    if (!entry) return "";
    if (now >= entry.expiresAt) {
      this.items.delete(key);
      return "";
    }
    this.items.delete(key);
    this.items.set(key, entry);
    return entry.value;
  }
}

module.exports = TTLCache;
