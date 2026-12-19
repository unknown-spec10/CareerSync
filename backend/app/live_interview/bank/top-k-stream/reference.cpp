#include <algorithm>
#include <string>
#include <unordered_map>
#include <utility>
#include <vector>

class TopK {
public:
    explicit TopK(int k) : k_(k) {}

    void observe(const std::string& item) {
        counts_[item] += 1;
    }

    std::vector<std::string> top() const {
        if (k_ <= 0 || counts_.empty()) return {};
        std::vector<std::pair<std::string, long long>> items(counts_.begin(), counts_.end());
        const size_t limit = std::min(items.size(), static_cast<size_t>(k_));
        std::partial_sort(
            items.begin(),
            items.begin() + static_cast<std::ptrdiff_t>(limit),
            items.end(),
            [](const auto& a, const auto& b) {
                if (a.second != b.second) return a.second > b.second;
                return a.first < b.first;
            });
        std::vector<std::string> out;
        out.reserve(limit);
        for (size_t i = 0; i < limit; ++i) {
            out.push_back(items[i].first);
        }
        return out;
    }

private:
    int k_;
    std::unordered_map<std::string, long long> counts_;
};
