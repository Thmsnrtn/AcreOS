## 2026-12-20 — Duet lane: a test-mode smoke for the paid-plan checkout

**Why.** Tom wants to run one live $49 Starter charge himself. Before that, the subscription path (signup, Checkout, `/api/stripe/webhook`, plan unlocked) needed a real Stripe test-mode run. The land and bh smokes cover Connect payments only; nothing exercised the subscription webhook end to end.

**What was added.** `stripe-subscription-smoke.yml`, on demand (workflow_dispatch, and on PRs that touch its own files):
- `scripts/stripe-subscription-smoke-fixture.mjs setup` makes a throwaway Clerk test user, reads `/api/organization` and `/api/stripe/products`, picks Starter monthly at 4900¢, and opens Checkout through `POST /api/stripe/checkout`.
- `tests/stripe-subscription-smoke.spec.ts` pays on the hosted page with Stripe's 4242 test card.
- `verify` waits for the webhook to set the org to `starter` / `active`, then checks `/api/stripe/subscription` (price, `livemode: false`) and `/api/usage/status`.
- `cleanup` always runs: cancels at period end and deletes the Clerk user.

**Guards.** Staging or localhost only; refuses a live Clerk key; the browser pays only on a `checkout.stripe.com` session whose id starts `cs_test_`. `tests/unit/stripeSubscriptionSmokeGuards.test.ts` pins both guards and the workflow shape; mutating the `cs_test_` check to `cs_` turns it red.

**Findings worth keeping.**
- A new org is created with `trialUsed: true`, so `POST /api/stripe/checkout` gives no Stripe trial: the first Starter checkout charges $49 at once. Tom's live test will be a real charge the moment he pays.
- An org that already has a live subscription is sent to the billing portal instead of Checkout, so the live test needs an account with none.
- The founding-member page shows no price by design: `FOUNDING_MEMBER_OFFER` has no tier or price until a founder decision sets them.

**Open.** Whatever the first staging run reports (catalog, webhook endpoint, secret) is recorded on the draft PR.
