#include <string>
#include <utility>
#include <vector>

struct Task {
    std::string id;
    long long start;
    long long duration;
    long long priority;
};

// Execution segments [id, units] for a single preemptive CPU (higher
// priority wins; ties break by earlier start, then smaller id).
// Consecutive units by the same task merge into one segment; idle gaps
// emit nothing.
std::vector<std::pair<std::string, long long>> timeline(
    const std::vector<Task>& tasks) {
    // your code here
    return {};
}
