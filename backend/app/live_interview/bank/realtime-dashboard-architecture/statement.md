# Design a Real-Time Operations Dashboard

Operations wants one screen that shows the state of 200 warehouses: inbound
throughput, backlog, exceptions and a live map. Today they refresh a
spreadsheet every ten minutes and phone each other about anomalies.

## What to design

- **Data path.** How events reach the browser: polling, server-sent events or
  websockets; what is pushed versus fetched on demand.
- **Rendering.** 200 tiles updating several times a second, plus a map. What
  re-renders, what is batched, and what you virtualise.
- **State and consistency.** Does every client see the same snapshot? What
  happens when a client reconnects after five minutes offline.
- **Backpressure.** A warehouse storm publishes 50x the normal event rate.
  What drops, what aggregates, and what the screen shows when data is stale.
- **Failure states.** The event stream dies silently at 2 a.m. How does the
  screen tell an operator it is no longer live.
- **Alerting.** Exceptions should reach the right person without a human
  watching the screen.

## What the interviewer will probe

Your wire format for an update, how you avoid re-rendering the whole grid for
one changed tile, the difference between "slow" and "wrong" on this screen, and
what you would measure in production to know the dashboard is healthy.
