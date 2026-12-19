class TopK {
  // Maintains the k most frequent items observed in a stream.
  constructor(k) {
    this.k = k;
    this.counts = new Map();
  }

  observe(item) {
    this.counts.set(item, (this.counts.get(item) || 0) + 1);
  }

  top() {
    if (this.k <= 0 || this.counts.size === 0) return [];
    return Array.from(this.counts.entries())
      .sort((a, b) => (b[1] !== a[1] ? b[1] - a[1] : a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
      .slice(0, this.k)
      .map(([item]) => item);
  }
}

module.exports = TopK;
