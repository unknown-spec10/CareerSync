// Build Order from Dependencies test harness (C++).
//
// Semantics under test:
// - every step runs after its dependencies
// - the alphabetically smallest ready step is scheduled next (deterministic)
// - a dependency that is never a step of its own is ignored
// - a dependency cycle returns an empty list
//
// The candidate's file (solution.cpp) must define:
//   std::vector<std::string> build_order(
//       const std::vector<std::pair<std::string, std::string>>& pairs);
// Structured results go to a random path in CADENCE_RESULT_PATH — never stdout.
// The env var is scrubbed in main and the process _exit()s immediately after
// writing, so no child process or exit hook can overwrite the result.

#include "solution.cpp"

#include <chrono>
#include <cstdio>
#include <cstdlib>
#include <string>
#include <utility>
#include <vector>
#include <unistd.h>

namespace {

using Pair = std::pair<std::string, std::string>;

struct CaseInput {
    std::vector<Pair> pairs;
    std::vector<std::string> expected;
};

CaseInput linear() {
    // "stdlib" is only ever a dependency, never a step: ignored per rule 3.
    return {{{"app", "lib"}, {"lib", "core"}, {"core", "stdlib"}},
            {"core", "lib", "app"}};
}

CaseInput externalDep() {
    // "external" is a dependency but never a step: it blocks nothing.
    return {{{"app", "lib"}, {"lib", "external"}}, {"lib", "app"}};
}

CaseInput emptyInput() {
    return {{}, {}};
}

CaseInput tiebreakA() {
    // "ext" is only ever a dependency, never a step: ignored per rule 3.
    return {{{"b", "a"}, {"c", "a"}, {"a", "ext"}}, {"a", "b", "c"}};
}

CaseInput tiebreakM() {
    // "m" likewise: it blocks nothing, and the ready steps order alphabetically.
    return {{{"z", "m"}, {"y", "m"}}, {"y", "z"}};
}

CaseInput cycleTwo() {
    return {{{"a", "b"}, {"b", "a"}}, {}};
}

CaseInput cycleThree() {
    return {{{"x", "y"}, {"y", "z"}, {"z", "x"}}, {}};
}

CaseInput diamond() {
    // "foundation" is external; a, b, c, d are the scheduled steps.
    return {{{"d", "b"}, {"d", "c"}, {"b", "a"}, {"c", "a"}, {"a", "foundation"}},
            {"a", "b", "c", "d"}};
}

bool runCase(const CaseInput& input, std::string& error) {
    const std::vector<std::string> got = build_order(input.pairs);
    if (got != input.expected) {
        std::string gotText = "[";
        for (size_t i = 0; i < got.size(); ++i) {
            if (i) gotText += ", ";
            gotText += got[i];
        }
        gotText += "]";
        error = "build_order returned " + gotText + ", expected the documented order";
        return false;
    }
    return true;
}

bool runStress(std::string& error) {
    const int steps = 1500;
    const int edgesPerStep = 2;
    const long long budgetMs = 400;
    std::vector<Pair> pairs;
    pairs.reserve(static_cast<size_t>(steps) * edgesPerStep);
    for (int i = 0; i < steps; ++i) {
        const std::string step = "step-" + std::to_string(i);
        for (int e = 0; e < edgesPerStep; ++e) {
            // Deterministic earlier dependency (self-loop at i=0 is a cycle only
            // against itself, which the graph as a whole still resolves because
            // step-0's edge points at itself -> cycle -> empty; avoid that: at
            // i=0 depend on an external input instead.
            const std::string dep = i == 0
                ? "external-input"
                : "step-" + std::to_string((static_cast<long long>(i) * 2654435761LL
                                            + static_cast<long long>(e) * 40503LL)
                                           % i);
            pairs.push_back({step, dep});
        }
    }
    auto started = std::chrono::steady_clock::now();
    build_order(pairs);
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

    // Each named case may assert several inputs; the first failure is reported.
    const auto runGroup = [&](const char* name, std::initializer_list<CaseInput> inputs) {
        std::string error;
        bool ok = true;
        for (const CaseInput& input : inputs) {
            if (!runCase(input, error)) {
                ok = false;
                break;
            }
        }
        ok ? ++passed : ++failed;
        caseResults.push_back({name, ok, error});
    };
    runGroup("linear_chain", {linear(), externalDep(), emptyInput()});
    runGroup("alphabetical_tiebreak", {tiebreakA(), tiebreakM()});
    runGroup("cycle_returns_empty", {cycleTwo(), cycleThree()});
    runGroup("diamond_dependencies", {diamond()});
    {
        std::string error;
        const bool ok = runStress(error);
        ok ? ++passed : ++failed;
        caseResults.push_back({"stress_3k_edges", ok, error});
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
