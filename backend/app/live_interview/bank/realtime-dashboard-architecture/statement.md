# Design a Real-Time Operations Dashboard

You are architecting a browser-based operations dashboard used by dispatchers to monitor live orders and active workers. The screen shows a filterable table of active items, summary metrics at the top, and a side drawer with live event history for any selected item.

## Current Scale & Constraints
- Up to **10,000 active items** visible in the workspace, with **300–500 status updates/second** during peak hours.
- Operators keep the tab open for **8-hour shifts** on mid-tier laptops over imperfect office Wi-Fi.
- Filtering, sorting, and opening a detail drawer must stay responsive with no visible jank or memory creep.

## What to Cover
1. Clarify freshness expectations, filtering behavior (client vs. server), and multi-tab usage.
2. Choose and justify the live transport layer, payload shape, and client state architecture.
3. Explain how you keep rendering smooth under bursty updates and prevent memory leaks over an 8-hour session.
4. Walk through disconnect/reconnect recovery so the UI never silently shows stale state.

Use the scratchpad to sketch state flow, transport events, and rendering optimizations.
