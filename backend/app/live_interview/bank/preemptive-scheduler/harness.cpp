// Preemptive Priority Scheduler Timeline test harness (C++).
//
// Semantics under test:
// - highest priority among arrived, unfinished tasks runs each unit
// - ties break by earlier start, then alphabetically smaller id
// - consecutive units by the same task merge into one output segment
// - idle gaps emit nothing
//
// The candidate's file (solution.cpp) must define struct Task and:
//   std::vector<std::pair<std::string, long long>> timeline(
//       const std::vector<Task>& tasks);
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

using Segment = std::pair<std::string, long long>;

Task t(const std::string& id, long long start, long long duration, long long priority) {
    Task task;
    task.id = id;
    task.start = start;
    task.duration = duration;
    task.priority = priority;
    return task;
}

bool runCase(const std::vector<Task>& tasks,
             const std::vector<Segment>& expected,
             std::string& error) {
    const std::vector<Segment> got = timeline(tasks);
    if (got != expected) {
        std::string gotText = "[";
        for (size_t i = 0; i < got.size(); ++i) {
            if (i) gotText += ", ";
            gotText += "(" + got[i].first + "," + std::to_string(got[i].second) + ")";
        }
        gotText += "]";
        error = "timeline returned " + gotText + ", expected the documented order";
        return false;
    }
    return true;
}

bool runSingle(std::string& error) {
    return runCase({t("a", 0, 4, 1)}, {{"a", 4}}, error);
}

bool runPreempt(std::string& error) {
    return runCase(
        {t("a", 0, 5, 1), t("b", 2, 2, 2)},
        {{"a", 2}, {"b", 2}, {"a", 3}},
        error
    );
}

bool runTies(std::string& error) {
    // 'b' arrived earlier: it keeps the CPU despite the alphabet.
    if (!runCase({t("b", 0, 2, 1), t("a", 3, 2, 1)}, {{"b", 2}, {"a", 2}}, error)) {
        return false;
    }
    // Same start, same priority: alphabetically smaller id first.
    return runCase({t("d", 0, 1, 1), t("c", 0, 1, 1)}, {{"c", 1}, {"d", 1}}, error);
}

bool runIdle(std::string& error) {
    return runCase({t("a", 5, 2, 1)}, {{"a", 2}}, error);
}

bool runStress(std::string& error) {
    const long long budgetMs = 400;
    std::vector<Task> tasks;
    for (int i = 0; i < 300; ++i) {
        char id[16];
        std::snprintf(id, sizeof(id), "t-%03d", i);
        tasks.push_back(t(
            id,
            (static_cast<long long>(i) * 7919LL) % 1000LL,
            (static_cast<long long>(i) * 31LL) % 10LL + 1LL,
            (static_cast<long long>(i) * 104729LL) % 50LL
        ));
    }
    auto started = std::chrono::steady_clock::now();
    timeline(tasks);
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
    run("single_task_segment", runSingle);
    run("priority_preempts", runPreempt);
    run("tie_earlier_then_alpha", runTies);
    run("idle_gap_skipped", runIdle);
    run("stress_2k_units", runStress);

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
