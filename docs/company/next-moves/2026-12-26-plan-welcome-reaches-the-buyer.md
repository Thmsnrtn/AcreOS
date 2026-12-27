## 2026-12-26 — The paid-plan welcome email reaches the buyer (first-sale re-check)

### What was wrong

After a paid checkout the webhook meant to send "Welcome to your plan". It
looked for the address in two fields our checkout never fills, so nobody got
it. Had it been sent, it would have named the old plan: the organization's row
still holds it at that moment.

### What changed

server/webhookHandlers.ts: sendPlanWelcome takes the address Stripe collected
(then the account owner's), reads the plan from the subscription the checkout
opened, sends on the system lane, and carries one key per checkout session so a
redelivered webhook does not send it twice. If the plan cannot be read, nothing
is sent and the log says so. A failure here never fails the webhook.

### Proof

tests/unit/planWelcomeReachesTheBuyer.test.ts (5 tests), plus the webhook test
files.

### Left open

- Nobody has seen this email arrive from a real checkout: it needs a paid test
  checkout on staging, which waits for the Stripe Tax set-up.
- The plan reading here is the same rule as in the billing re-sync PR of the
  same day; once both have landed it can call that helper.
