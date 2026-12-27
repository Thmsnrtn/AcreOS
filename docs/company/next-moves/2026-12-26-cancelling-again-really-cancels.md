## 2026-12-26 — Cancelling again after changing your mind really cancels (first-sale re-check)

### What was wrong

Cancelling a plan sent Stripe one fixed idempotency key per subscription. For
24 hours Stripe answers a repeated key with its first response and applies
nothing. A customer who cancelled, kept the plan in the billing portal and then
cancelled again the same day was told it was cancelled while it went on
renewing.

### What changed

server/stripeService.ts: cancelAtPeriodEnd sends no fixed key. Setting the flag
twice is harmless, so the call needs none.

### Proof

tests/unit/cancellingAgainReallyCancels.test.ts plays the sequence against a
Stripe double that honors idempotency keys. The second-cancel test fails on
main's version.

### Left open

Nothing for this path.
