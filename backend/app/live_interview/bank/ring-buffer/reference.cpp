#include <string>
#include <utility>
#include <vector>

class RingBuffer {
public:
    explicit RingBuffer(int capacity)
        : capacity_(capacity > 0 ? capacity : 0),
          buf_(static_cast<size_t>(capacity_)) {}

    bool push(const std::string& item) {
        if (count_ >= capacity_) return false;
        buf_[static_cast<size_t>(tail_)] = item;
        tail_ = (tail_ + 1) % capacity_;
        ++count_;
        return true;
    }

    std::string pop() {
        if (count_ == 0) return "";
        std::string item = std::move(buf_[static_cast<size_t>(head_)]);
        buf_[static_cast<size_t>(head_)].clear();
        head_ = (head_ + 1) % capacity_;
        --count_;
        return item;
    }

    int size() const {
        return count_;
    }

private:
    int capacity_;
    std::vector<std::string> buf_;
    int head_ = 0;
    int tail_ = 0;
    int count_ = 0;
};
