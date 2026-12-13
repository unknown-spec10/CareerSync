class RingBuffer {
  // A fixed-capacity FIFO with O(1) push and pop. pop() returns "" when
  // empty; test values are never empty.
  constructor(capacity) {
    // your data structures here
  }

  // False when full: no overwrite, no silent drop.
  push(item) {
    // your code here
    return false;
  }

  pop() {
    // your code here
    return "";
  }

  size() {
    // your code here
    return 0;
  }
}

module.exports = RingBuffer;
