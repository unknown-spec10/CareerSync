// Rate Limiter test harness (C++).
//
// Semantics under test (timestamps are MILLISECONDS):
// - at most 5 admitted requests per client in any 60-second sliding window (t-60000, t]
// - rejected requests are NOT stored: they never reset or extend the window
//
// The candidate's file (solution.cpp) must define class RateLimiter with:
//   bool allow(const std::string& client_id, long long timestamp);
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

struct Call {
    std::string client;
    long long ts;
    bool expected;
};

std::vector<Call> burst() {
    std::vector<Call> calls;
    for (long long t = 1000; t <= 5000; t += 1000) calls.push_back({"a", t, true});
    calls.push_back({"a", 6000, false});
    return calls;
}

std::vector<Call> sliding() {
    return {
        {"a", 0, true}, {"a", 10000, true}, {"a", 20000, true}, {"a", 30000, true},
        {"a", 40000, true},
        {"a", 50000, false},
        {"a", 60500, true},   // the request at t=0 has slid out of the window
        {"a", 61000, false},  // 5 admitted again
    };
}

std::vector<Call> rejectsNotStored() {
    std::vector<Call> calls;
    for (long long t = 1000; t <= 5000; t += 1000) calls.push_back({"b", t, true});
    calls.push_back({"b", 6000, false});
    calls.push_back({"b", 7000, false});
    calls.push_back({"b", 8000, false});
    calls.push_back({"b", 61000, true});   // if rejects were stored, these would still block
    calls.push_back({"b", 62000, true});
    calls.push_back({"b", 62500, false});
    return calls;
}

bool runCalls(const std::vector<Call>& calls, std::string& error) {
    RateLimiter rl;
    for (const auto& call : calls) {
        bool got = rl.allow(call.client, call.ts);
        if (got != call.expected) {
            error = "allow('" + call.client + "', " + std::to_string(call.ts) + ") returned "
                    + (got ? "true" : "false") + ", expected " + (call.expected ? "true" : "false");
            return false;
        }
    }
    return true;
}

bool runStress(std::string& error) {
    const int clients = 2000;
    const int per = 10;
    const long long budgetMs = 400;
    RateLimiter rl;
    auto started = std::chrono::steady_clock::now();
    for (int c = 0; c < clients; ++c) {
        const std::string cid = "client-" + std::to_string(c);
        for (int i = 0; i < per; ++i) rl.allow(cid, static_cast<long long>(i) * 3000);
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

    const char* names[] = {"basic_burst", "sliding_eviction", "rejects_not_stored"};
    auto run = [&](const std::vector<Call>& calls) {
        std::string error;
        const bool ok = runCalls(calls, error);
        ok ? ++passed : ++failed;
        caseResults.push_back({names[caseResults.size()], ok, error});
    };
    run(burst());
    run(sliding());
    run(rejectsNotStored());
    {
        std::string error;
        const bool ok = runStress(error);
        ok ? ++passed : ++failed;
        caseResults.push_back({"stress_20k_ops", ok, error});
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
    ::_exit(0);  // hard exit: no atexit hooks, no lingering children
}
