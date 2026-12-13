#include <string>
#include <vector>

class TopK {
public:
    // Maintains the k most frequent items observed in a stream.
    explicit TopK(int k) {
        // your data structures here
    }

    // observe() records one occurrence.
    void observe(const std::string& item) {
        // your code here
    }

    // top() -> the k most frequent items, ties alphabetical.
    std::vector<std::string> top() const {
        // your code here
        return {};
    }
};
