#include <functional>
#include <queue>
#include <string>
#include <unordered_map>
#include <unordered_set>
#include <utility>
#include <vector>

// Deterministic topological order for [step, depends_on] pairs.
std::vector<std::string> build_order(
    const std::vector<std::pair<std::string, std::string>>& pairs) {
    if (pairs.empty()) return {};

    std::unordered_set<std::string> steps;
    steps.reserve(pairs.size());
    for (const auto& p : pairs) {
        steps.insert(p.first);
    }

    std::unordered_map<std::string, int> in_degree;
    std::unordered_map<std::string, std::unordered_set<std::string>> dependents;
    in_degree.reserve(steps.size());
    dependents.reserve(steps.size());
    for (const auto& s : steps) {
        in_degree[s] = 0;
    }

    for (const auto& p : pairs) {
        const auto& step = p.first;
        const auto& dep = p.second;
        if (steps.count(dep) && dependents[dep].insert(step).second) {
            in_degree[step] += 1;
        }
    }

    std::priority_queue<std::string, std::vector<std::string>, std::greater<std::string>> ready;
    for (const auto& kv : in_degree) {
        if (kv.second == 0) ready.push(kv.first);
    }

    std::vector<std::string> order;
    order.reserve(steps.size());
    while (!ready.empty()) {
        std::string current = ready.top();
        ready.pop();
        order.push_back(current);
        auto it = dependents.find(current);
        if (it != dependents.end()) {
            for (const auto& next : it->second) {
                if (--in_degree[next] == 0) {
                    ready.push(next);
                }
            }
        }
    }

    return order.size() == steps.size() ? order : std::vector<std::string>{};
}
