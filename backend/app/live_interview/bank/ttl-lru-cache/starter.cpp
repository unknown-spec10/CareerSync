#include <string>

class TTLCache {
public:
    // Fixed-capacity LRU cache where entries expire after their TTL.
    // get() returns "" for a miss; test values are never empty.
    explicit TTLCache(int capacity) {
        // your data structures here
    }

    void put(const std::string& key, const std::string& value,
             double ttlSeconds, double now) {
        // your code here
    }

    std::string get(const std::string& key, double now) {
        // your code here
        return "";
    }
};
