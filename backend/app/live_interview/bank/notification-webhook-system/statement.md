# Design a Notification Webhook System

You are the engineer responsible for letting customers subscribe to events from
your platform over HTTP webhooks. Today a single background worker POSTs to
customer endpoints with no retries; a customer's endpoint being slow takes the
worker down with it.

## What to design

- **Delivery guarantees.** At-least-once delivery, ordering expectations per
  subscriber, and what "delivered" means when the receiver times out.
- **Retries and backoff.** Which failure classes are retried, for how long, and
  how a dead endpoint stops consuming workers without losing events.
- **Isolation.** One slow or hostile subscriber must not delay the rest. Decide
  where the queue, the workers and the per-subscriber limit live.
- **Idempotency.** Receivers will see duplicates; say what the contract asks of
  them and what your signature scheme proves.
- **Scale.** 10k events/minute, 500 subscribers, bursty traffic around product
  launches.
- **Failure drill.** A subscriber returns 500s for an hour, then recovers.
  Walk through what you stored, what you replay, and what the customer sees.

## What the interviewer will probe

Your data model for delivery attempts, how you observe a stuck subscriber,
what you do with the first event when the queue is full, and which part of the
design you would cut if you had one week.
