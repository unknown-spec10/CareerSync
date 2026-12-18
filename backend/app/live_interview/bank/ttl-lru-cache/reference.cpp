#include <list>
#include <queue>
#include <string>
#include <unordered_map>
#include <vector>

class TTLCache {
public:
    explicit TTLCache(int capacity) : capacity_(capacity) {}

    void put(const std::string& key, const std::string& value,
             double ttlSeconds, double now) {
        if (capacity_ <= 0) return;
        purgeExpired(now);
        const long long ver = ++version_;
        const double expiresAt = now + ttlSeconds;

        auto it = index_.find(key);
        if (it != index_.end()) {
            it->second->value = value;
            it->second->expiresAt = expiresAt;
            it->second->version = ver;
            order_.splice(order_.begin(), order_, it->second);
        } else {
            order_.push_front({key, value, expiresAt, ver});
            index_[key] = order_.begin();
        }
        expiryHeap_.push({expiresAt, ver, key});

        while (static_cast<int>(order_.size()) > capacity_) {
            index_.erase(order_.back().key);
            order_.pop_back();
        }

        if (static_cast<int>(expiryHeap_.size()) > capacity_ * 4) {
            std::priority_queue<ExpiryItem, std::vector<ExpiryItem>, ExpiryCompare> rebuilt;
            for (const auto& node : order_) {
                rebuilt.push({node.expiresAt, node.version, node.key});
            }
            expiryHeap_.swap(rebuilt);
        }
    }

    std::string get(const std::string& key, double now) {
        auto it = index_.find(key);
        if (it == index_.end()) return "";
        if (now >= it->second->expiresAt) {
            order_.erase(it->second);
            index_.erase(it);
            return "";
        }
        order_.splice(order_.begin(), order_, it->second);
        return it->second->value;
    }

private:
    struct Node {
        std::string key;
        std::string value;
        double expiresAt;
        long long version;
    };

    struct ExpiryItem {
        double expiresAt;
        long long version;
        std::string key;
    };

    struct ExpiryCompare {
        bool operator()(const ExpiryItem& a, const ExpiryItem& b) const {
            return a.expiresAt > b.expiresAt;
        }
    };

    void purgeExpired(double now) {
        while (!expiryHeap_.empty() && expiryHeap_.top().expiresAt <= now) {
            const ExpiryItem top = expiryHeap_.top();
            expiryHeap_.pop();
            auto it = index_.find(top.key);
            if (it != index_.end() && it->second->version == top.version) {
                order_.erase(it->second);
                index_.erase(it);
            }
        }
    }

    int capacity_;
    long long version_ = 0;
    std::list<Node> order_;
    std::unordered_map<std::string, std::list<Node>::iterator> index_;
    std::priority_queue<ExpiryItem, std::vector<ExpiryItem>, ExpiryCompare> expiryHeap_;
};
