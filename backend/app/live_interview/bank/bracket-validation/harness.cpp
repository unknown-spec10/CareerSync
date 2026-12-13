// Bracket Sequence Validation test harness (C++).
//
// Semantics under test:
// - only (), [], {} matter; every other character is ignored
// - same-type closing, properly nested
//
// The candidate's file (solution.cpp) must define:
//   bool is_balanced(const std::string& text);
// Structured results go to a random path in CADENCE_RESULT_PATH — never stdout.
// The env var is scrubbed in main and the process _exit()s immediately after
// writing, so no child process or exit hook can overwrite the result.

#include "solution.cpp"

#include <cstdio>
#include <cstdlib>
#include <string>
#include <vector>
#include <unistd.h>

namespace {

struct Call {
    std::string text;
    bool expected;
};

std::vector<Call> mixedNested() {
    return {
        {"{[()()]}", true},
        {"a(b[c]d)e", true},
    };
}

std::vector<Call> wrongOrder() {
    return {
        {"([)]", false},
        {"{[}]", false},
        {"{(})", false},
    };
}

std::vector<Call> unmatched() {
    return {
        {")", false},
        {"(((", false},
        {"}", false},
        {"([{]}", false},
    };
}

std::vector<Call> ignoresOther() {
    return {
        {"no brackets here", true},
        {"", true},
        {"()[]{}", true},
        {"x)y(", false},
    };
}

bool runCalls(const std::vector<Call>& calls, std::string& error) {
    for (const auto& call : calls) {
        bool got = is_balanced(call.text);
        if (got != call.expected) {
            error = "is_balanced(\"" + call.text + "\") returned "
                    + (got ? "true" : "false") + ", expected "
                    + (call.expected ? "true" : "false");
            return false;
        }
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

    const char* names[] = {"mixed_nested", "wrong_closing_order", "unmatched_brackets", "ignores_other_chars"};
    const auto run = [&](const std::vector<Call>& calls) {
        std::string error;
        const bool ok = runCalls(calls, error);
        ok ? ++passed : ++failed;
        caseResults.push_back({names[caseResults.size()], ok, error});
    };
    run(mixedNested());
    run(wrongOrder());
    run(unmatched());
    run(ignoresOther());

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
