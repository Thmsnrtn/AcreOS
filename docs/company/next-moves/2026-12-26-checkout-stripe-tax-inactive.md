## 2026-12-26 — Checkout says so when Stripe Tax isn't set up

**Session:** Duet checkout thread. **Branch:** `claude/duet-checkout-stripe-tax-not-ready`.

## What changed

`POST /api/stripe/checkout` (and every other route that starts a Stripe
Checkout Session and lands in `Errors.internal`) used to answer a Stripe
refusal with the generic 500 "Something broke on our end". When the refusal is
Stripe's `stripe_tax_inactive` code, which Stripe sends when a session asks for
automatic tax while the account's Tax settings are unfinished, the customer now
gets a 503 `CHECKOUT_UNAVAILABLE` saying checkout isn't available right now,
nothing was charged and the plan wasn't changed. The server log names the
setting to finish (Stripe Dashboard > Settings > Tax, head office address) with
Stripe's request id.

Tax is not switched off. `createCheckoutSession` still asks for automatic tax;
whether AcreOS charges tax is a founder decision.

## Why

The staging subscription smoke (PR 1550) gets through signup and the plan list,
then `POST /api/stripe/checkout` returns the generic 500 on every run (Dec 22,
Dec 26). The checkout code always sets `automatic_tax: { enabled: true }`, and
the live account's Tax settings read as pending with no head office on Dec 22.
That makes `stripe_tax_inactive` the leading explanation. It is NOT confirmed:
the staging log line for the failing request has not been read. If this lands
and the smoke still shows a 500 (not a 503), the cause is something else.

## Still open (founder)

- Finish Stripe Tax setup in test mode (staging) and live mode, or decide to
  turn automatic tax off. Then re-run the PR 1550 smoke.
- Optional: raise a founder alert (alertSpine) on this refusal instead of a log
  line. Not done here because `server/utils` does not import services.

## Tests

`tests/unit/checkoutStripeTaxInactive.test.ts` drives the real billing route.
Changing the matched code made 3 of its 5 tests fail.
