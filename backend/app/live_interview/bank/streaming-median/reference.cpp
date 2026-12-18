#include <functional>
#include <queue>
#include <vector>

class MedianStream {
public:
    void observe(int value) {
        low_.push(value);
        high_.push(low_.top());
        low_.pop();
        if (high_.size() > low_.size()) {
            low_.push(high_.top());
            high_.pop();
        }
    }

    double median() const {
        if (low_.empty()) return 0.0;
        if (low_.size() > high_.size()) {
            return static_cast<double>(low_.top());
        }
        return (static_cast<double>(low_.top()) + static_cast<double>(high_.top())) / 2.0;
    }

private:
    std::priority_queue<int> low_;
    std::priority_queue<int, std::vector<int>, std::greater<int>> high_;
};
