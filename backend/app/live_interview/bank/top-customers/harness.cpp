// Top Customers by Revenue test harness (C++).
//
// Semantics under test:
// - total per customer = sum(quantity * unit price) over their rows
// - an order for an item with no price row is dropped; a customer seen only
//   in dropped rows never appears
// - sort by total descending, ties alphabetically; k caps the list
//
// The candidate's file (solution.cpp) must define struct Order and:
//   std::vector<std::pair<std::string, long long>> top_customers(
//       const std::vector<Order>& orders,
//       const std::vector<std::pair<std::string, long long>>& prices,
//       int k);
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

using PriceRow = std::pair<std::string, long long>;
using Result = std::pair<std::string, long long>;

struct CaseInput {
    std::vector<Order> orders;
    std::vector<PriceRow> prices;
    int k;
    std::vector<Result> expected;
};

Order o(const std::string& customer, const std::string& item, long long quantity) {
    Order order;
    order.customer = customer;
    order.item = item;
    order.quantity = quantity;
    return order;
}

CaseInput basic() {
    return {
        {o("ann", "apple", 2), o("bob", "apple", 1), o("ann", "pear", 1)},
        {{"apple", 10}, {"pear", 5}},
        2,
        {{"ann", 25}, {"bob", 10}},
    };
}

CaseInput ties() {
    return {
        {o("b", "x", 1), o("a", "x", 1)},
        {{"x", 5}},
        2,
        {{"a", 5}, {"b", 5}},
    };
}

CaseInput unknown() {
    return {
        {o("ann", "apple", 1), o("ann", "ghost", 3), o("zed", "ghost", 9)},
        {{"apple", 7}},
        5,
        {{"ann", 7}},  // zed appears only in dropped rows
    };
}

CaseInput empty() {
    return {{}, {}, 3, {}};
}

bool runCase(const CaseInput& input, std::string& error) {
    const std::vector<Result> got = top_customers(input.orders, input.prices, input.k);
    if (got != input.expected) {
        std::string gotText = "[";
        for (size_t i = 0; i < got.size(); ++i) {
            if (i) gotText += ", ";
            gotText += "(" + got[i].first + "," + std::to_string(got[i].second) + ")";
        }
        gotText += "]";
        error = "top_customers returned " + gotText + ", expected the documented order";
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
    // basic_join also asserts k larger than the customer count.
    runGroup("basic_join", {basic(), {basic().orders, basic().prices, 5, basic().expected}});
    runGroup("ties_alpha", {ties()});
    runGroup("unknown_items_dropped", {unknown()});
    runGroup("empty_input", {empty()});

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
