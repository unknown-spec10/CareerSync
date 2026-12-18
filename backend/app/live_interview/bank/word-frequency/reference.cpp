#include <algorithm>
#include <cctype>
#include <string>
#include <unordered_map>
#include <utility>
#include <vector>

// The n most frequent words as (word, count), ties alphabetical.
std::vector<std::pair<std::string, long long>> top_words(
    const std::vector<std::string>& lines, int n) {
    if (n <= 0 || lines.empty()) return {};
    std::unordered_map<std::string, long long> counts;
    for (const auto& line : lines) {
        std::string token;
        for (unsigned char ch : line) {
            if (std::isalnum(ch)) {
                token.push_back(static_cast<char>(std::tolower(ch)));
            } else if (!token.empty()) {
                counts[token] += 1;
                token.clear();
            }
        }
        if (!token.empty()) {
            counts[token] += 1;
        }
    }

    std::vector<std::pair<std::string, long long>> ranked(counts.begin(), counts.end());
    const size_t limit = std::min(ranked.size(), static_cast<size_t>(n));
    std::partial_sort(
        ranked.begin(),
        ranked.begin() + static_cast<std::ptrdiff_t>(limit),
        ranked.end(),
        [](const auto& a, const auto& b) {
            if (a.second != b.second) return a.second > b.second;
            return a.first < b.first;
        });
    ranked.resize(limit);
    return ranked;
}
