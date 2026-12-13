// LRU Cache with TTL Eviction test harness (C++).
//
// Semantics under test:
// - at most capacity entries; new-key insert at capacity evicts the least
//   recently used (an expired entry is never recent)
// - expired at query time (now - put_now >= ttl) is a miss, never a refresh
// - put on an existing key updates value+ttl and refreshes recency, never evicts
//
// The candidate's file (solution.cpp) must define class TTLCache with:
//   explicit TTLCache(int capacity);
//   void put(const std::string& key, const std::string& value,
//            double ttlSeconds, double now);
//   std::string get(const std::string& key, double now);
// Structured results go to a random path in CADENCE_RESULT_PATH — never stdout.
// The env var is scrubbed in main and the process _exit()s immediately after
// writing, so no child process or exit hook can overwrite the result.

#include "solution.cpp"

#include <chrono>
#include <cstdio>
#include <cstdlib>
#include <string>
#include <vector>
#include <unistd.h>

namespace {

bool runBasic(std::string& error) {
    TTLCache cache(3);
    cache.put("a", "A", 10, 0);
    if (cache.get("a", 5) != "A") { error = "get('a', 5) should be a live hit"; return false; }
    if (cache.get("a", 10) != "") { error = "get('a', 10) should be a miss: age 10 >= ttl 10"; return false; }
    if (cache.get("a", 15) != "") { error = "an expired entry must not resurrect"; return false; }
    return true;
}

bool runLru(std::string& error) {
    TTLCache cache(2);
    cache.put("a", "A", 100, 0);
    cache.put("b", "B", 100, 1);
    if (cache.get("a", 2) != "A") { error = "get('a', 2) should hit and refresh recency"; return false; }
    cache.put("c", "C", 100, 3);  // at capacity: 'b' is the least recent
    const char* keys[] = {"b", "a", "c"};
    const char* expected[] = {"", "A", "C"};
    for (int i = 0; i < 3; ++i) {
        const std::string got = cache.get(keys[i], 4);
        if (got != expected[i]) {
            error = std::string("get('") + keys[i] + "', 4) returned \"" + got + "\", expected \"" + expected[i] + "\"";
            return false;
        }
    }
    return true;
}

bool runExpiredFrees(std::string& error) {
    TTLCache cache(1);
    cache.put("a", "A", 5, 0);
    cache.put("b", "B", 100, 10);  // 'a' expired: its slot must be reusable
    if (cache.get("b", 11) != "B") { error = "the expired entry's slot was not reused"; return false; }
    if (cache.get("a", 11) != "") { error = "the expired entry must be gone"; return false; }
    return true;
}

bool runPutRefreshes(std::string& error) {
    TTLCache cache(2);
    cache.put("a", "A1", 10, 0);
    cache.put("a", "A2", 20, 5);  // existing key: update + refresh, no eviction
    if (cache.get("a", 24) != "A2") { error = "the later put's ttl must apply (age 19 < 20)"; return false; }
    if (cache.get("a", 25) != "") { error = "age 20 >= ttl 20 must be a miss"; return false; }
    return true;
}

bool runCapacityOne(std::string& error) {
    TTLCache cache(1);
    cache.put("a", "A", 100, 0);
    cache.put("b", "B", 100, 1);  // 'a' evicted
    if (cache.get("a", 2) != "") { error = "capacity-one eviction did not remove the older key"; return false; }
    if (cache.get("b", 2) != "B") { error = "capacity-one eviction did not keep the newer key"; return false; }
    return true;
}

bool runStress(std::string& error) {
    const long long budgetMs = 400;
    // 200 keys cycling through a 50-slot cache: every round evicts, and the
    // 20k put/get pairs stay O(1) for a ring/ordered-map design.
    TTLCache cache(50);
    auto started = std::chrono::steady_clock::now();
    for (int round = 0; round < 10; ++round) {
        const double now = static_cast<double>(round);
        for (int i = 0; i < 200; ++i) {
            const std::string key = "key-" + std::to_string(i);
            cache.put(key, "v", 5.0, now);
            cache.get(key, now);
        }
    }
    long long ms = std::chrono::duration_cast<std::chrono::milliseconds>(
        std::chrono::steady_clock::now() - started
    ).count();
    if (ms > budgetMs) {
        error = std::to_string(ms) + "ms exceeds the " + std::to_string(budgetMs) + "ms budget";
        return false;
    }
    return true;
}

std::string jsonEscape(const std::string& s) {
    std::string out;
    for (char c : s) {
        if (c == '"' || c == '\\') out += '\\';
        out += c;
    }
    return out;
}

struct CaseResult {
    std::string name;
    bool passed;
    std::string error;
};

}  // namespace

int main(int, char**) {
    const char* envPath = std::getenv("CADENCE_RESULT_PATH");
    const std::string resultPath = envPath ? envPath : "";
    unsetenv("CADENCE_RESULT_PATH");  // candidate code cannot discover the path
    if (resultPath.empty()) return 1;

    const auto writeResult = [](const std::string& path, const std::string& json) -> bool {
        FILE* out = std::fopen(path.c_str(), "w");
        if (!out) return false;
        std::fwrite(json.data(), 1, json.size(), out);
        std::fflush(out);
        std::fclose(out);
        return true;
    };

    std::vector<CaseResult> caseResults;
    int passed = 0, failed = 0;

    const auto run = [&](const char* name, bool (*fn)(std::string&)) {
        std::string error;
        const bool ok = fn(error);
        ok ? ++passed : ++failed;
        caseResults.push_back({name, ok, error});
    };
    run("basic_ttl_miss", runBasic);
    run("lru_evicts_least_recent", runLru);
    run("expired_frees_slot", runExpiredFrees);
    run("put_refreshes_ttl_and_recency", runPutRefreshes);
    run("capacity_one", runCapacityOne);
    run("stress_20k_ops", runStress);

    std::string json = "{\"passed\":" + std::to_string(passed)
                     + ",\"failed\":" + std::to_string(failed) + ",\"cases\":[";
    for (size_t i = 0; i < caseResults.size(); ++i) {
        const CaseResult& c = caseResults[i];
        if (i) json += ",";
        json += "{\"name\":\"" + c.name + "\",\"passed\":"
              + (c.passed ? std::string("true") : std::string("false"))
              + ",\"error\":\"" + jsonEscape(c.error) + "\"}";
    }
    json += "]}";

    if (!writeResult(resultPath, json)) return 1;
    ::_exit(0);  // hard exit: no atexit hooks, no lingering children
}
