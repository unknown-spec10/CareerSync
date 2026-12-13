#include <string>
#include <utility>
#include <vector>

// A valid execution order for [step, depends_on] pairs: dependencies run
// first, the alphabetically smallest ready step is scheduled next. A
// cycle returns an empty vector.
std::vector<std::string> build_order(
    const std::vector<std::pair<std::string, std::string>>& pairs) {
    // your code here
    return {};
}
