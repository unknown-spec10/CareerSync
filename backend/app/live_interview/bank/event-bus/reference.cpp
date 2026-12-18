#include <functional>
#include <list>
#include <memory>
#include <string>
#include <unordered_map>
#include <vector>

class EventBus {
public:
    using Handler = std::function<void(const std::string&)>;

    std::function<void()> subscribe(const std::string& event, Handler handler) {
        const size_t id = next_id_++;
        auto& bucket = listeners_[event];
        bucket.order.push_back({id, std::move(handler)});
        bucket.index[id] = std::prev(bucket.order.end());
        return [this, event, id]() { remove(event, id); };
    }

    std::function<void()> once(const std::string& event, Handler handler) {
        auto off = std::make_shared<std::function<void()>>();
        *off = subscribe(event, [off, fn = std::move(handler)](const std::string& payload) {
            if (*off) (*off)();
            fn(payload);
        });
        return [off]() {
            if (*off) (*off)();
        };
    }

    int emit(const std::string& event, const std::string& payload = "") {
        auto it = listeners_.find(event);
        if (it == listeners_.end() || it->second.order.empty()) return 0;
        std::vector<Entry> snapshot(
            it->second.order.begin(), it->second.order.end());
        int invoked = 0;
        for (const auto& entry : snapshot) {
            auto cur = listeners_.find(event);
            if (cur == listeners_.end() || cur->second.index.find(entry.id) == cur->second.index.end()) {
                continue;
            }
            ++invoked;
            try {
                entry.handler(payload);
            } catch (...) {
                // Isolate handler failures so remaining subscribers still run.
            }
        }
        return invoked;
    }

private:
    struct Entry {
        size_t id;
        Handler handler;
    };

    struct Bucket {
        std::list<Entry> order;
        std::unordered_map<size_t, std::list<Entry>::iterator> index;
    };

    void remove(const std::string& event, size_t id) {
        auto it = listeners_.find(event);
        if (it == listeners_.end()) return;
        auto idx = it->second.index.find(id);
        if (idx == it->second.index.end()) return;
        it->second.order.erase(idx->second);
        it->second.index.erase(idx);
        if (it->second.order.empty()) {
            listeners_.erase(it);
        }
    }

    size_t next_id_ = 0;
    std::unordered_map<std::string, Bucket> listeners_;
};
