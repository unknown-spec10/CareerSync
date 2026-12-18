#include <deque>
#include <string>
#include <unordered_map>

class RateLimiter {
public:
    explicit RateLimiter(int limit = 5, long long window_ms = 60000)
        : limit_(limit), window_ms_(window_ms) {}

    // Rule: at most 5 requests per client in any 60-second sliding window (ms).
    bool allow(const std::string& client_id, long long timestamp) {
        const long long cutoff = timestamp - window_ms_;
        auto it = clients_.find(client_id);
        if (it != clients_.end()) {
            auto& q = it->second;
            while (!q.empty() && q.front() <= cutoff) {
                q.pop_front();
            }
            if (q.empty()) {
                clients_.erase(it);
            } else if (static_cast<int>(q.size()) >= limit_) {
                return false;
            }
        }
        clients_[client_id].push_back(timestamp);
        return true;
    }

private:
    int limit_;
    long long window_ms_;
    std::unordered_map<std::string, std::deque<long long>> clients_;
};
