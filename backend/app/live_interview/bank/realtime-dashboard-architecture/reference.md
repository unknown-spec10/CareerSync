---
summary: Combine a WebSocket/SSE delta stream with requestAnimationFrame frame-batched normalized state updates, virtualized table rendering, bounded event ring buffers, and sequence-based reconnect recovery to stay 60fps across 8-hour shifts.
---

## 1. Requirements & Key Bottlenecks

- **Scale:** 10,000 active items, 300–500 status updates/second (~5–8 updates per 16ms frame), open continuously for 8 hours on mid-tier laptops over flaky Wi-Fi.
- **Primary failure modes to avoid:**
  1. Re-rendering the React tree 500 times/second (main-thread starvation & jank).
  2. Rendering 10,000 DOM rows at once (layout/paint collapse).
  3. Unbounded event history arrays or orphaned listeners leaking hundreds of megabytes over 8 hours.
  4. Silent stale state after a brief Wi-Fi drop.

## 2. Transport Layer & Payload Design

- **Transport choice:** **WebSockets** (or **SSE** if purely server-to-client with HTTP/2 multiplexing; WebSockets win if dispatchers send frequent live commands/subscriptions over the same socket).
- **Compact delta payloads:** Fetch an initial compressed snapshot (`GET /items?cursor=...`) with a monotonic `seq` number, then stream minimal field diffs (`{ seq, id, patch: { status, eta, updatedAt } }`) rather than full item objects.
- **Multi-tab efficiency:** Optionally share one WebSocket across tabs via a `SharedWorker` or `BroadcastChannel` leader election so opening 3 tabs does not triple server connections and bandwidth.

## 3. Client State & Frame-Coalesced Rendering

- **Normalized external store:** Keep `itemsById: Map<id, Item>` and derived summary counters outside React's component tree (e.g., Zustand / custom external store with `useSyncExternalStore`) so non-visible row updates never trigger full-tree re-renders.
- **Frame batching (`requestAnimationFrame`):** Buffer incoming socket deltas into a `pendingPatches: Map<id, Patch>` (coalescing multiple updates to the same `id` within one frame) and flush once per animation frame (~60Hz) or at a 100–250ms cadence for summary metrics.
- **Row virtualization:** Render only the ~25–40 visible rows (`@tanstack/react-virtual`) with fixed row heights and fine-grained per-row selectors (`useItem(id)`), so updating item `#412` only re-renders row `#412` if it is on screen.
- **Filtering & sorting:** Keep active filter/sort indices updated incrementally or memoized off the visible window; offload heavy multi-column sorts over 10k items to a Web Worker if filter latency exceeds 16ms.
- **8-hour memory hygiene:** Cap per-item event history in a fixed-size ring buffer (e.g., last 100 events in memory, fetch older pages on demand in the side drawer), evict closed/completed items from `itemsById`, and clean up all timers/subscriptions on unmount.

## 4. Disconnect, Reconnect & Staleness Recovery

- **Heartbeat & liveness:** Server sends periodic pings (e.g., every 15s); if no message arrives for 30s, mark the connection degraded and surface a clear non-blocking "Reconnecting — data may be stale" banner.
- **Exponential backoff with jitter:** Reconnect at 1s, 2s, 4s, ... capped at 30s, plus immediate retry on browser `online` / `visibilitychange` events.
- **Gap detection & resync:** Every delta carries a monotonic `seq`. On reconnect, send `last_seq`:
  - If the server still holds the delta window in a short ring buffer, replay missed deltas cleanly.
  - If the gap is too old (or `seq` jumps unexpectedly), trigger a full snapshot resync and atomically swap `itemsById` before resuming deltas.
