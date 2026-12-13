// Running Median of a Stream test harness (C++).
//
// Semantics under test:
// - median() is the middle value (odd count) or the mean of the two middle
//   values (even count), reflecting all observations so far
// - duplicates and negatives count like any other value
//
// The candidate's file (solution.cpp) must define class MedianStream with:
//   void observe(int value);
//   double median();
// Structured results go to a random path in CADENCE_RESULT_PATH — never stdout.
// The env var is scrubbed in main and the process _exit()s immediately after
// writing, so no child process or exit hook can overwrite the result.

#include "solution.cpp"

#include <chrono>
#include <cmath>
#include <cstdio>
#include <cstdlib>
#include <string>
#include <vector>
#include <unistd.h>

namespace {

const double kEps = 1e-9;

std::string check(double got, double expected) {
    if (std::fabs(got - expected) > kEps) {
        return "median() returned " + std::to_string(got) + ", expected "
             + std::to_string(expected);
    }
    return "";
}

bool runOdd(std::string& error) {
    MedianStream stream;
    for (int v : {5, 1, 3}) stream.observe(v);
    error = check(stream.median(), 3.0);
    return error.empty();
}

bool runEven(std::string& error) {
    MedianStream stream;
    for (int v : {1, 2, 3, 4}) stream.observe(v);
    error = check(stream.median(), 2.5);
    return error.empty();
}

bool runRunning(std::string& error) {
    MedianStream stream;
    const int values[] = {2, 10, 1, 8};
    const double expected[] = {2.0, 6.0, 2.0, 5.0};
    for (int i = 0; i < 4; ++i) {
        stream.observe(values[i]);
        error = check(stream.median(), expected[i]);
        if (!error.empty()) return false;
    }
    return true;
}

bool runDuplicates(std::string& error) {
    MedianStream stream;
    for (int v : {-5, -5, 7, 7}) stream.observe(v);
    error = check(stream.median(), 1.0);
    return error.empty();
}

bool runStress(std::string& error) {
    const long long budgetMs = 400;
    MedianStream stream;
    long long state = 123456789LL;
    auto started = std::chrono::steady_clock::now();
    for (int i = 0; i < 20000; ++i) {
        state = (1103515245LL * state + 12345LL) % (1LL << 31);
        stream.observe(static_cast<int>(state % 20001LL) - 10000);
        if (i % 1000 == 999) stream.median();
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
    run("odd_median", runOdd);
    run("even_median", runEven);
    run("running_median", runRunning);
    run("duplicates_and_negatives", runDuplicates);
    run("stress_20k_observes", runStress);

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
