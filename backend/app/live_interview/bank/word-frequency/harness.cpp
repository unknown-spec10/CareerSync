// Top Words in Text test harness (C++).
//
// Semantics under test:
// - words are maximal alphanumeric runs of the LOWERCASED text
// - counts accumulate across all lines
// - sort by count descending, ties alphabetical (word ascending)
//
// The candidate's file (solution.cpp) must define:
//   std::vector<std::pair<std::string, long long>> top_words(
//       const std::vector<std::string>& lines, int n);
// Structured results go to a random path in CADENCE_RESULT_PATH — never stdout.
// The env var is scrubbed in main and the process _exit()s immediately after
// writing, so no child process or exit hook can overwrite the result.

#include "solution.cpp"

#include <cstdio>
#include <cstdlib>
#include <string>
#include <utility>
#include <vector>
#include <unistd.h>

namespace {

struct CaseInput {
    std::vector<std::string> lines;
    int n;
    std::vector<std::pair<std::string, long long>> expected;
};

CaseInput basic() {
    return {{"The cat and the dog", "the cat"}, 2, {{"the", 3}, {"cat", 2}}};
}

CaseInput ties() {
    return {{"b a b a c"}, 3, {{"a", 2}, {"b", 2}, {"c", 1}}};
}

CaseInput normalization() {
    return {{"Hello, HELLO! hello?", "World."}, 5, {{"hello", 3}, {"world", 1}}};
}

CaseInput empty() {
    return {{}, 3, {}};
}

bool runCase(const CaseInput& input, std::string& error) {
    const std::vector<std::pair<std::string, long long>> got = top_words(input.lines, input.n);
    if (got != input.expected) {
        std::string gotText = "[";
        for (size_t i = 0; i < got.size(); ++i) {
            if (i) gotText += ", ";
            gotText += "(" + got[i].first + "," + std::to_string(got[i].second) + ")";
        }
        gotText += "]";
        error = "top_words returned " + gotText + ", expected the documented order";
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

    const char* names[] = {"basic_counts", "ties_alpha_order", "normalization", "empty_input"};
    const auto run = [&](const CaseInput& input) {
        std::string error;
        const bool ok = runCase(input, error);
        ok ? ++passed : ++failed;
        caseResults.push_back({names[caseResults.size()], ok, error});
    };
    run(basic());
    run(ties());
    run(normalization());
    run(empty());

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
