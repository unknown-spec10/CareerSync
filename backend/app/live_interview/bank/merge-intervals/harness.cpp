// Merge Intervals test harness (C++).
//
// Semantics under test:
// - overlapping and touching intervals merge ([1,3]+[3,5] -> [1,5])
// - contained intervals disappear; output is sorted with no overlaps
// - empty input returns empty
//
// The candidate's file (solution.cpp) must define:
//   std::vector<std::pair<int,int>> merge(std::vector<std::pair<int,int>>)
// Structured results go to a random path in CADENCE_RESULT_PATH — never stdout.
// The env var is scrubbed in main and the process _exit()s immediately after
// writing, so no child process or exit hook can overwrite the result.

#include "solution.cpp"

#include <algorithm>
#include <chrono>
#include <cstdio>
#include <cstdlib>
#include <string>
#include <utility>
#include <vector>
#include <unistd.h>

namespace {

using Interval = std::pair<int, int>;
using Intervals = std::vector<Interval>;

bool sameAs(Intervals a, Intervals b) {
    std::sort(a.begin(), a.end());
    std::sort(b.begin(), b.end());
    return a == b;
}

Intervals referenceMerge(Intervals intervals) {
    std::sort(intervals.begin(), intervals.end());
    Intervals out;
    for (const Interval& iv : intervals) {
        if (!out.empty() && iv.first <= out.back().second) {
            out.back().second = std::max(out.back().second, iv.second);
        } else {
            out.push_back(iv);
        }
    }
    return out;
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

    const auto check = [&](const char* name, const Intervals& given, const Intervals& expected) {
        try {
            Intervals got = merge(given);
            if (!sameAs(got, expected)) {
                add(name, "merge output differs from the expected intervals");
            } else {
                add(name, "");
            }
        } catch (...) {
            add(name, "merge threw");
        }
    };

    check("overlapping_pair", {{1, 3}, {2, 6}}, {{1, 6}});
    check("touching_merges", {{1, 3}, {3, 5}}, {{1, 5}});
    check("unsorted_input", {{5, 7}, {1, 3}, {2, 6}, {8, 10}}, {{1, 7}, {8, 10}});
    check("contained_dropped", {{1, 10}, {2, 3}, {4, 5}}, {{1, 10}});
    check("empty_input", {}, {});
    check("single_point", {{7, 7}}, {{7, 7}});

    {   // stress: 5k deterministic intervals, reference-checked, 400ms budget
        const int count = 5000;
        const long long budgetMs = 400;
        Intervals intervals;
        intervals.reserve(count);
        for (int i = 0; i < count; ++i) {
            int s = (int)(((long long)i * 2654435761LL) % 100000);
            intervals.push_back({s, s + (i % 300)});
        }
        auto started = std::chrono::steady_clock::now();
        Intervals got = merge(intervals);
        long long ms = std::chrono::duration_cast<std::chrono::milliseconds>(
            std::chrono::steady_clock::now() - started
        ).count();
        if (!sameAs(got, referenceMerge(intervals))) {
            add("stress_5k_intervals", "stress output differs from the reference merge");
        } else if (ms > budgetMs) {
            add("stress_5k_intervals", std::to_string(ms) + "ms exceeds the " + std::to_string(budgetMs) + "ms budget");
        } else {
            add("stress_5k_intervals", "");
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
