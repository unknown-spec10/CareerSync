#include <string>

class RingBuffer {
public:
    // A fixed-capacity FIFO with O(1) push and pop. pop() returns ""
    // when empty; test values are never empty.
    explicit RingBuffer(int capacity) {
        // your data structures here
    }

    // False when full: no overwrite, no silent drop.
    bool push(const std::string& item) {
        // your code here
        return false;
    }

    std::string pop() {
        // your code here
        return "";
    }

    int size() {
        // your code here
        return 0;
    }
};
