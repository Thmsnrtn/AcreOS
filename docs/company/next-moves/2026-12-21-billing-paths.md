## 2026-12-21 — Billing paths: every upgrade button works, a failed payment can be fixed, annual can be bought, a refused invitation says why

### What was wrong

- The plan comparison dialog opened over Settings → Billing on every arrival, and none of its buttons did anything. The usage-limit banner's Upgrade button went to the public pricing page, whose button is a sign-up link, so a signed-in customer landed back on Today.
- A customer whose card failed followed the payment-failed email to Billing and found no way to update the card, manage the plan or cancel. Every subscriber saw "Current period — – —", and nothing showed the end date after cancelling.
- The annual price is the first one a visitor sees, and there was no way to buy it. Nothing recorded that an organization pays yearly, so the renewal notice promised at checkout would never have been sent.
- An invited teammate whose invitation was refused (wrong email, expired, revoked) saw "Joining organization…" and was put into a new, empty organization of their own.

### What changed

- The dialog's buttons open the same checkout as the plan cards. Choosing Free opens the cancel flow. The dialog now opens only from a link that names a plan (`#billing?tier=pro`); a bare `#billing` shows the page. The buttons say "Upgrade to Pro" / "Switch to Starter", the plan cards' words: "Start free trial" on a button that can charge today would be untrue. The banner links to `/settings#billing?tier=<next>`.
- `GET /api/stripe/subscription` returns any live subscription (past due, unpaid, paused and incomplete included), its period from `subscriptionPeriod`, and `ends_at`. Settings shows it on both Account and Billing, with "Your last payment failed" and Update payment method, Manage and Cancel. The permission needed is unchanged.
- The Stripe webhook writes `organizations.billing_interval`. Settings has a "Bill annually" switch, shown only when every plan has a yearly Stripe price at its published amount. No price, coupon or plan was created or changed.
- A refused invitation shows the server's reason and waits, with "Use a different account" (keeps the invitation across the sign-out) and "Continue anyway". A lost connection also offers "Try again". Signing in from an invitation link now returns to the invitation; it was sent to /today, which dropped the token.

- `scripts/ratchets/colon-any.json` goes from 1208 to 1207: the subscription read lost an untyped callback.

### Proof

42 new tests in four files, all passing. They drive the real Settings page, the real sign-in page, the real route and the real webhook handler; the interval test uses a real database and then runs the renewal-notice job. Stripe and Clerk are fakes.

Fourteen mutations, each putting one old behaviour back; each turned a test red:

- dialog buttons with nothing behind them; the dialog on a bare `#billing`; the banner to `/pricing`; the banner pressed while already on Settings
- only active or trialing subscriptions returned; no period; no subscription card on Billing; no re-read after cancelling
- interval not written; the annual choice ignored; any yearly price accepted, whatever its amount
- a refused invitation redirecting; the token dropped at sign-in; the sign-out marker signing the new account out

With the neighbouring tests: 30 files, 450 tests, all passing.

`npm run check`: every step passed, over two runs. The first passed the type checks and stopped at a stale-high ratchet, which is lowered here. The second passed everything except `check:tests`, which the machine killed for memory; that step had passed in the first run on the same code

### Left open

- The advertised 14-day trial and what happens to billing when an organization is erased: both wait on the founder.
- An organization that already pays yearly is recorded as yearly at its next Stripe subscription event, not before. There is no backfill.
- A subscriber's upgrade opens the Stripe billing portal (one subscription per organization). Whether it can switch plan or interval there depends on the portal's settings in Stripe, which were not checked.
- The annual or monthly choice a visitor makes on the pricing page is not carried into Settings.
