# Triage a Tail-Latency Production Incident

Twenty minutes after a routine backend release, alerts fire for your core submission API. Customers are reporting random timeouts, though the site is not completely down.

## Initial Signals
- **Traffic:** ~200 requests/second (normal for this time of day).
- **Latency:** p50 barely moved (110ms to 125ms), while **p99 jumped from 180ms to 4.2s** with a **3% timeout rate**.
- **Infrastructure:** App server CPU is steady at ~35%, but database connection pool wait times are climbing fast.
- **Recent deploy:** Touched a response cache key format and added a small audit-log write inside the submission flow.

## What to Cover
1. Clarify what telemetry, logs, and controls (rollbacks, feature flags) are available before acting.
2. Walk through how you separate **immediate user mitigation** from **root-cause investigation**.
3. Form concrete hypotheses for why p99 spiked while p50 and CPU stayed flat, and state the exact checks that confirm or rule out each one.
4. Propose the short-term fix and the longer-term guardrails to keep this failure class out of production.

Use the scratchpad to track your hypotheses, diagnostic checks, and mitigation timeline.
