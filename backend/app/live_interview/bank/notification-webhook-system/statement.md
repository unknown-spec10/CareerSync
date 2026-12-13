# Design a Reliable Webhook Delivery System

You are designing the outbound webhook system for a B2B SaaS platform. Whenever an important event occurs (payment settled, invoice failed, document signed), the platform must deliver an HTTP POST notification to customer-configured endpoints.

## Current Scale & Constraints
- Peak load is roughly **5,000 events/second** across **10,000+ customer endpoints**.
- Customer endpoints are outside your control: some respond in 50ms, some hang for 30 seconds, and some go down for hours.
- Customers need a way to inspect delivery logs and verify that incoming requests genuinely came from your platform.

## What to Cover
1. Clarify delivery guarantees, payload limits, and failure expectations before jumping into components.
2. Outline the end-to-end architecture from event ingestion to outbound HTTP delivery and retries.
3. Explain how you isolate slow or failing tenants so one bad endpoint cannot back up delivery for everyone else.
4. Walk through security, observability, and how you would handle sudden traffic spikes.

Use the scratchpad to sketch your components, data schemas, and key trade-offs as we talk.
