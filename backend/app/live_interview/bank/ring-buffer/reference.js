class RingBuffer {
  // A fixed-capacity FIFO with O(1) push and pop.
  constructor(capacity) {
    this.capacity = Math.max(0, capacity);
    this.buf = new Array(this.capacity).fill("");
    this.head = 0;
    this.tail = 0;
    this.count = 0;
  }

  push(item) {
    if (this.count >= this.capacity) return false;
    this.buf[this.tail] = item;
    this.tail = (this.tail + 1) % this.capacity;
    this.count += 1;
    return true;
  }

  pop() {
    if (this.count === 0) return "";
    const item = this.buf[this.head];
    this.buf[this.head] = "";
    this.head = (this.head + 1) % this.capacity;
    this.count -= 1;
    return item;
  }

  size() {
    return this.count;
  }
}

module.exports = RingBuffer;
