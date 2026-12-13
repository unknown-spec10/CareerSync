// Fixed-Capacity Ring Buffer test harness (C++).
//
// Semantics under test:
// - FIFO with fixed capacity; push on full returns false and stores nothing
// - pop on empty is a miss (""); size() is always the live count
// - memory stays fixed however many cycles run
//
// The candidate's file (solution.cpp) must define class RingBuffer with:
//   explicit RingBuffer(int capacity);
//   bool push(const std::string& item);
//   std::string pop();
//   int size();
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

bool runFifo(std::string& error) {
    RingBuffer buf(3);
    for (const char* item : {"a", "b", "c"}) {
        if (buf.push(item) != true) {
            error = std::string("push('") + item + "') on a non-full buffer must return true";
            return false;
        }
    }
    for (const char* expected : {"a", "b", "c"}) {
        const std::string got = buf.pop();
        if (got != expected) {
            error = std::string("pop() returned \"") + got + "\", expected \"" + expected + "\"";
            return false;
        }
    }
    if (buf.pop() != "") { error = "pop() on an empty buffer must be a miss"; return false; }
    if (buf.size() != 0) { error = "size() after draining must be 0"; return false; }
    return true;
}

bool runFullPush(std::string& error) {
    RingBuffer buf(2);
    buf.push("a");
    buf.push("b");
    if (buf.push("c") != false) { error = "push() on a full buffer must return false (no overwrite)"; return false; }
    if (buf.pop() != "a") { error = "a rejected push must not have dropped the oldest item"; return false; }
    if (buf.push("c") != true) { error = "push() after a pop must succeed again"; return false; }
    for (const char* expected : {"b", "c"}) {
        const std::string got = buf.pop();
        if (got != expected) {
            error = std::string("pop() returned \"") + got + "\", expected \"" + expected + "\"";
            return false;
        }
    }
    return true;
}

bool runWrap(std::string& error) {
    RingBuffer buf(2);
    for (int cycle = 0; cycle < 5; ++cycle) {
        const std::string first = "x" + std::to_string(cycle);
        const std::string second = "y" + std::to_string(cycle);
        if (buf.push(first) != true || buf.push(second) != true) {
            error = "cycle " + std::to_string(cycle) + ": pushes into a drained buffer must succeed";
            return false;
        }
        if (buf.size() != 2) {
            error = "cycle " + std::to_string(cycle) + ": size() must be 2 when full";
            return false;
        }
        for (const std::string& expected : {first, second}) {
            const std::string got = buf.pop();
            if (got != expected) {
                error = "cycle " + std::to_string(cycle) + ": pop() returned \"" + got
                      + "\", expected \"" + expected + "\"";
                return false;
            }
        }
    }
    return true;
}

bool runInterleaved(std::string& error) {
    RingBuffer buf(3);
    for (int i = 0; i < 9; ++i) {
        const std::string item = "i" + std::to_string(i);
        if (buf.push(item) != true) {
            error = "push(\"" + item + "\") must succeed while below capacity";
            return false;
        }
        // From the second index on, every push is paired with a pop, so the
        // occupancy stabilises at two and the FIFO order stays checkable.
        if (i >= 2) {
            const std::string expected = "i" + std::to_string(i - 2);
            const std::string got = buf.pop();
            if (got != expected) {
                error = "pop() returned \"" + got + "\", expected \"" + expected + "\"";
                return false;
            }
        }
    }
    if (buf.size() != 2) {
        error = "size() must be 2 after the interleaving, got " + std::to_string(buf.size());
        return false;
    }
    for (const char* expected : {"i7", "i8"}) {
        const std::string got = buf.pop();
        if (got != expected) {
            error = std::string("pop() returned \"") + got + "\", expected \"" + expected + "\"";
            return false;
        }
    }
    return true;
}

bool runEmptyPop(std::string& error) {
    RingBuffer buf(2);
    if (buf.pop() != "") { error = "pop() on a fresh empty buffer must be a miss"; return false; }
    if (buf.size() != 0) { error = "size() on a fresh buffer must be 0"; return false; }
    return true;
}

bool runStress(std::string& error) {
    const long long budgetMs = 400;
    RingBuffer buf(1000);
    auto started = std::chrono::steady_clock::now();
    for (int i = 0; i < 50000; ++i) {
        const std::string item = "item-" + std::to_string(i);
        if (buf.push(item) != true) { error = "push/pop alternation failed at stress volume"; return false; }
        if (buf.pop() == "") { error = "push/pop alternation failed at stress volume"; return false; }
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
    run("fifo_order", runFifo);
    run("full_push_rejected", runFullPush);
    run("wrap_around", runWrap);
    run("interleaved_ops", runInterleaved);
    run("empty_pop_miss", runEmptyPop);
    run("stress_100k_ops", runStress);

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
