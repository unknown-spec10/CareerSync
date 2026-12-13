#include <functional>
#include <string>

class EventBus {
public:
    // Ordered pub/sub with handler error isolation. subscribe/once return
    // an idempotent unsubscribe callable; emit runs handlers in
    // subscription order, never throws when a handler throws, and returns
    // how many handlers were invoked.
    std::function<void()> subscribe(
        const std::string& event,
        std::function<void(const std::string&)> handler) {
        // your code here
        return [] {};
    }

    std::function<void()> once(
        const std::string& event,
        std::function<void(const std::string&)> handler) {
        // your code here
        return [] {};
    }

    int emit(const std::string& event, const std::string& payload = "") {
        // your code here
        return 0;
    }
};
