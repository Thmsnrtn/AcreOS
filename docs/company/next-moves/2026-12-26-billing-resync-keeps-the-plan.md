## 2026-12-26 — Support's billing re-sync keeps the paid plan (first-sale re-check)

### What was wrong

When Pax support re-synced an account's billing, it stored the Stripe price's
lookup key as the plan. No plan table knows that value, so the account was
treated as free: the remedy for a billing problem took a paying customer's
plan away. It also looked at the newest subscription only, so an unfinished
second checkout could stand in for the plan already running, and it stored
Stripe's spelling of a cancelled status instead of ours.

### What changed

- server/services/stripeSubscriptionState.ts (new): one reading of a Stripe
  subscription (its plan, its stored status, which one is running).
- server/webhookHandlers.ts: the subscription webhook uses it. No behavior
  change; the code moved.
- server/ai/supportAgent.ts: the re-sync and the subscription lookup use it.
  A price we cannot place leaves the stored plan alone, and the tool's answer
  says whether the plan was read from Stripe.

### Proof

tests/unit/billingResyncKeepsThePlan.realdb.test.ts (6 tests, real Postgres,
Stripe mocked). The as-any ratchet goes 866 to 864, measured on main `0434e8497`.

### Left open

- Nothing compares stored plans with Stripe on a schedule. The runbook names a
  "Sync Stripe Status" button that does not exist.
