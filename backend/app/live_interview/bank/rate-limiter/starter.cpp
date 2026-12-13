#include <deque>
#include <string>
#include <unordered_map>

class RateLimiter {
public:
    // Rule: at most 5 requests per client in any 60-second sliding window.
    bool allow(const std::string& client_id, long long timestamp) {
        // your code here
        return true;
    }
};
