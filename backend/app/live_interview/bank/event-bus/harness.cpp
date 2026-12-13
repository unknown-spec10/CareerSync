// Pub/Sub Event Bus test harness (C++).
//
// Semantics under test:
// - handlers run in subscription order; emit returns how many were invoked
// - a throwing handler does not stop later handlers and emit itself never throws
// - unsubscribe is idempotent and stops future invocations
// - once() removes its handler after the first invocation
//
// The candidate's file (solution.cpp) must define class EventBus with:
//   std::function<void()> subscribe(const std::string& event,
//                                   std::function<void(const std::string&)> handler);
//   std::function<void()> once(const std::string& event,
//                              std::function<void(const std::string&)> handler);
//   int emit(const std::string& event, const std::string& payload = "");
// Structured results go to a random path in CADENCE_RESULT_PATH — never stdout.
// The env var is scrubbed in main and the process _exit()s immediately after
// writing, so no child process or exit hook can overwrite the result.

#include "solution.cpp"

#include <cstdio>
#include <cstdlib>
#include <functional>
#include <stdexcept>
#include <string>
#include <vector>
#include <unistd.h>

namespace {

bool runOrdered(std::string& error) {
    EventBus bus;
    std::vector<std::string> calls;
    bus.subscribe("tick", [&](const std::string&) { calls.push_back("h1"); });
    bus.subscribe("tick", [&](const std::string&) { calls.push_back("h2"); });
    const int count = bus.emit("tick", "1");
    if (calls != std::vector<std::string>{"h1", "h2"}) {
        error = "handlers did not run in subscription order";
        return false;
    }
    if (count != 2) {
        error = "emit returned " + std::to_string(count) + ", expected 2";
        return false;
    }
    return true;
}

bool runErrorIsolation(std::string& error) {
    EventBus bus;
    bool afterRan = false;
    bus.subscribe("tick", [](const std::string&) { throw std::runtime_error("handler exploded"); });
    bus.subscribe("tick", [&](const std::string&) { afterRan = true; });
    int count = 0;
    try {
        count = bus.emit("tick", "");  // must not throw
    } catch (...) {
        error = "emit propagated a handler exception";
        return false;
    }
    if (!afterRan) {
        error = "the handler after the throwing one was never invoked";
        return false;
    }
    if (count != 2) {
        error = "emit returned " + std::to_string(count) + ", expected 2 (the throwing handler still counts)";
        return false;
    }
    return true;
}

bool runUnsubscribe(std::string& error) {
    EventBus bus;
    int calls = 0;
    auto off = bus.subscribe("tick", [&](const std::string&) { ++calls; });
    off();
    off();  // idempotent
    const int count = bus.emit("tick", "");
    if (calls != 0) {
        error = "an unsubscribed handler was still invoked";
        return false;
    }
    if (count != 0) {
        error = "emit returned " + std::to_string(count) + ", expected 0";
        return false;
    }
    return true;
}

bool runOnce(std::string& error) {
    EventBus bus;
    std::vector<std::string> calls;
    bus.once("tick", [&](const std::string&) { calls.push_back("once"); });
    bus.subscribe("tick", [&](const std::string&) { calls.push_back("always"); });
    bus.emit("tick", "");
    bus.emit("tick", "");
    if (calls != std::vector<std::string>{"once", "always", "always"}) {
        error = "once() handler was not removed after its first invocation";
        return false;
    }
    const int third = bus.emit("tick", "");
    if (third != 1) {
        error = "third emit returned " + std::to_string(third) + ", expected 1";
        return false;
    }
    return true;
}

bool runUnknown(std::string& error) {
    EventBus bus;
    const int count = bus.emit("nobody-subscribed", "");
    if (count != 0) {
        error = "emit returned " + std::to_string(count) + ", expected 0 for an unknown event";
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

    const char* names[] = {
        "ordered_delivery", "error_isolation", "unsubscribe_stops_calls",
        "once_auto_removes", "unknown_event_zero",
    };
    const auto run = [&](bool (*fn)(std::string&)) {
        std::string error;
        const bool ok = fn(error);
        ok ? ++passed : ++failed;
        caseResults.push_back({names[caseResults.size()], ok, error});
    };
    run(runOrdered);
    run(runErrorIsolation);
    run(runUnsubscribe);
    run(runOnce);
    run(runUnknown);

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
