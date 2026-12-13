// LRU Cache test harness (C++).
//
// Semantics under test:
// - get refreshes recency; put on an existing key updates + refreshes (not a new insert)
// - put of a NEW key at capacity evicts the least recently used
// - get on a missing key returns -1 without changing order
// - O(1) amortized for both operations
//
// The candidate's file (solution.cpp) must define class LRUCache with:
//   LRUCache(int capacity); int get(int key); void put(int key, int value);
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

struct Step {
    std::string op;
    int a;
    int b;
};

std::string runScript(const std::vector<Step>& steps) {
    LRUCache* cache = nullptr;
    for (const Step& s : steps) {
        if (s.op == "new") cache = new LRUCache(s.a);
        else if (s.op == "put") cache->put(s.a, s.b);
        else {
            int got = cache->get(s.a);
            if (got != s.b) {
                delete cache;
                return "get(" + std::to_string(s.a) + ") returned " + std::to_string(got)
                     + ", expected " + std::to_string(s.b);
            }
        }
    }
    delete cache;
    return "";
}

struct CaseResult {
    std::string name;
    bool passed;
    std::string error;
};

std::string jsonEscape(const std::string& s) {
    std::string out;
    for (char c : s) {
        if (c == '"' || c == '\\') out += '\\';
        out += c;
    }
    return out;
}

}  // namespace

int main(int, char**) {
    const char* envPath = std::getenv("CADENCE_RESULT_PATH");
    const std::string resultPath = envPath ? envPath : "";
    unsetenv("CADENCE_RESULT_PATH");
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

    const auto add = [&](const char* name, const std::string& error) {
        const bool ok = error.empty();
        ok ? ++passed : ++failed;
        caseResults.push_back({name, ok, error});
    };

    add("basic_eviction", runScript({
        {"new", 2, 0},
        {"put", 1, 1}, {"put", 2, 2},
        {"get", 1, 1},
        {"put", 3, 3},
        {"get", 2, -1}, {"get", 3, 3}, {"get", 1, 1},
    }));
    add("update_refreshes", runScript({
        {"new", 2, 0},
        {"put", 1, 1}, {"put", 2, 2},
        {"put", 1, 10},  // update refreshes key 1
        {"put", 3, 3},  // evicts key 2, not key 1
        {"get", 1, 10}, {"get", 2, -1},
    }));
    add("get_refreshes", runScript({
        {"new", 2, 0},
        {"put", 1, 1}, {"put", 2, 2},
        {"get", 1, 1},  // key 1 becomes most recent
        {"put", 3, 3},  // evicts key 2
        {"get", 2, -1}, {"get", 1, 1},
    }));
    add("capacity_one", runScript({
        {"new", 1, 0},
        {"put", 1, 1}, {"put", 2, 2},
        {"get", 1, -1}, {"get", 2, 2},
    }));

    {   // stress: 20k mixed ops, capacity 100, 500 keys, 400ms budget
        const int keys = 500, capacity = 100, ops = 20000;
        const long long budgetMs = 400;
        LRUCache cache(capacity);
        auto started = std::chrono::steady_clock::now();
        for (int i = 0; i < ops; ++i) {
            int key = (i * 37) % keys;
            if (i % 3 == 0) cache.get(key);
            else cache.put(key, i);
        }
        long long ms = std::chrono::duration_cast<std::chrono::milliseconds>(
            std::chrono::steady_clock::now() - started
        ).count();
        if (ms > budgetMs) {
            add("stress_20k_ops", std::to_string(ms) + "ms exceeds the " + std::to_string(budgetMs) + "ms budget");
        } else {
            add("stress_20k_ops", "");
        }
    }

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
    ::_exit(0);
}
