#include <algorithm>
#include <utility>
#include <vector>

// Merge overlapping/touching [start, end] intervals; sorted output.
std::vector<std::pair<int, int>> merge(std::vector<std::pair<int, int>> intervals) {
    if (intervals.empty()) return {};
    std::sort(intervals.begin(), intervals.end());
    std::vector<std::pair<int, int>> merged;
    merged.reserve(intervals.size());
    merged.push_back(intervals[0]);
    for (size_t i = 1; i < intervals.size(); ++i) {
        if (intervals[i].first <= merged.back().second) {
            if (intervals[i].second > merged.back().second) {
                merged.back().second = intervals[i].second;
            }
        } else {
            merged.push_back(intervals[i]);
        }
    }
    return merged;
}
