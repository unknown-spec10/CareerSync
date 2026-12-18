#include <string>
#include <vector>

// True when every (), [], {} in text is balanced and properly nested.
// All other characters are ignored.
bool is_balanced(const std::string& text) {
    std::vector<char> stack;
    for (char ch : text) {
        if (ch == '(' || ch == '[' || ch == '{') {
            stack.push_back(ch);
        } else if (ch == ')' || ch == ']' || ch == '}') {
            if (stack.empty()) return false;
            const char open = stack.back();
            if ((ch == ')' && open != '(') ||
                (ch == ']' && open != '[') ||
                (ch == '}' && open != '{')) {
                return false;
            }
            stack.pop_back();
        }
    }
    return stack.empty();
}
