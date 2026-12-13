// Top-K Items in a Stream test harness (C++).
//
// Semantics under test:
// - top() returns the k most frequent items, most frequent first
// - ties break alphabetically; fewer than k distinct items returns all
//
// The candidate's file (solution.cpp) must define class TopK with:
//   explicit TopK(int k);
//   void observe(const std::string& item);
//   std::vector<std::string> top() const;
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

struct CaseInput {
    int k;
    std::vector<std::string> observes;
    std::vector<std::string> expected;
};

CaseInput basic() {
    return {2, {"a", "a", "b", "c"}, {"a", "b"}};
}

CaseInput ties() {
    return {3, {"b", "a", "c"}, {"a", "b", "c"}};
}

CaseInput lateComer() {
    return {1, {"a", "b", "b"}, {"b"}};
}

CaseInput growing() {
    return {2, {"a", "b", "b", "c", "c", "c"}, {"c", "b"}};
}

bool runCase(const CaseInput& input, std::string& error) {
    TopK topk(input.k);
    for (const auto& item : input.observes) topk.observe(item);
    const std::vector<std::string> got = topk.top();
    if (got != input.expected) {
        std::string gotText = "[";
        for (size_t i = 0; i < got.size(); ++i) {
            if (i) gotText += ", ";
            gotText += got[i];
        }
        gotText += "]";
        error = "top() returned " + gotText + ", expected the documented order";
        return false;
    }
    return true;
}

bool runStress(std::string& error) {
    const int items = 2000;
    const int per = 10;
    const int k = 100;
    const long long budgetMs = 400;
    TopK topk(k);
    auto started = std::chrono::steady_clock::now();
    for (int i = 0; i < items; ++i) {
        const std::string item = "item-" + std::to_string(i);
        for (int j = 0; j < per; ++j) topk.observe(item);
    }
    long long ms = std::chrono::duration_cast<std::chrono::milliseconds>(
        std::chrono::steady_clock::now() - started
    ).count();
    topk.top();  // one final query: a per-observe re-rank is what blows the budget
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

    const char* names[] = {"basic_ranking", "ties_alpha", "late_comer_rises", "growing_counts"};
    const auto run = [&](const CaseInput& input) {
        std::string error;
        const bool ok = runCase(input, error);
        ok ? ++passed : ++failed;
        caseResults.push_back({names[caseResults.size()], ok, error});
    };
    run(basic());
    run(ties());
    run(lateComer());
    run(growing());
    {
        std::string error;
        const bool ok = runStress(error);
        ok ? ++passed : ++failed;
        caseResults.push_back({"stress_20k_observes", ok, error});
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
