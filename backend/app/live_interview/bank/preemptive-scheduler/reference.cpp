#include <algorithm>
#include <queue>
#include <string>
#include <utility>
#include <vector>

struct Task {
    std::string id;
    long long start;
    long long duration;
    long long priority;
};

namespace {
struct ActiveTask {
    std::string id;
    long long start;
    long long remaining;
    long long priority;
};

struct ActiveTaskWorse {
    bool operator()(const ActiveTask& a, const ActiveTask& b) const {
        if (a.priority != b.priority) return a.priority < b.priority;
        if (a.start != b.start) return a.start > b.start;
        return a.id > b.id;
    }
};
}  // namespace

// Event-driven O(N log N) preemptive priority scheduler timeline.
std::vector<std::pair<std::string, long long>> timeline(
    const std::vector<Task>& tasks) {
    if (tasks.empty()) return {};
    std::vector<Task> ordered = tasks;
    std::sort(ordered.begin(), ordered.end(), [](const Task& a, const Task& b) {
        return a.start < b.start;
    });

    std::priority_queue<ActiveTask, std::vector<ActiveTask>, ActiveTaskWorse> ready;
    std::vector<std::pair<std::string, long long>> segments;
    size_t idx = 0;
    long long now = 0;

    while (idx < ordered.size() || !ready.empty()) {
        if (ready.empty()) {
            now = std::max(now, ordered[idx].start);
        }
        while (idx < ordered.size() && ordered[idx].start <= now) {
            const auto& t = ordered[idx++];
            ready.push({t.id, t.start, t.duration, t.priority});
        }

        ActiveTask current = ready.top();
        ready.pop();
        const long long run = idx < ordered.size()
            ? std::min(current.remaining, ordered[idx].start - now)
            : current.remaining;

        if (!segments.empty() && segments.back().first == current.id) {
            segments.back().second += run;
        } else {
            segments.emplace_back(current.id, run);
        }

        now += run;
        current.remaining -= run;
        if (current.remaining > 0) {
            ready.push(current);
        }
    }

    return segments;
}
