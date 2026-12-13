# Debug a Production Latency Incident

It is 09:20 on a Tuesday. Your API's p99 latency went from 180 ms to 4.2 s
overnight. Error rates are normal. The deploy at 02:00 was a one-line config
change to a caching layer. Support has four tickets; the on-call dashboard is
green because all health checks pass.

## What to design and discuss

- **Triage order.** What you look at first, second and third, and what each
  signal would rule in or out.
- **Hypotheses.** Walk through at least three plausible causes and the
  measurement that would confirm or kill each one.
- **The cache change.** What a cache that stopped expiring, or started
  stampeding, would look like from the outside.
- **Blast radius.** Which requests are slow: all of them, one endpoint, one
  tenant, one region. How you would find that out in the next five minutes.
- **Mitigation versus diagnosis.** When you roll back, when you add capacity,
  and how you keep the diagnostic evidence you will need afterwards.
- **Follow-up.** The alert that should have fired, the dashboard that should
  have shown it, and the one metric you would add.

## What the interviewer will probe

The difference between a symptom and a cause, what you do when the graphs show
nothing, how you communicate during the incident, and how you would prove the
fix worked rather than assuming it did.
