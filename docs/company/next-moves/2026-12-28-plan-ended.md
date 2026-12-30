## 2026-12-28 — A plan that has ended is not chased or charged again

**What was wrong.**
A plan that ended while a payment was overdue kept its dunning clock. The 6-hourly sweep went on emailing and texting a Free account, made it read-only, tried to charge the old invoice on days 1, 3 and 7, and gave the plan a new end date, which restarted the 90-day borrower wind-down. A guarantee refund took any Stripe error for "already cancelled" and dropped the subscription id, so a timeout left it billing with nothing pointing at it. The last dunning step said "cancelled" without telling Stripe. Two open checkout pages could both be paid. Late Stripe events were believed though no longer true.

**What changed.**
- Every path that ends a plan (Stripe's deletion or update event, dunning, guarantee refund, erasure) now also clears the dunning clock and closes the open dunning events, and never moves an end date already set (`server/services/planEnd.ts`). The founder chat's cancellation goes through Stripe's event.
- An organization whose plan has ended is no longer in the dunning list, so it is not messaged, restricted or charged. The sweep first repairs organizations already stuck.
- The last dunning step cancels at Stripe first. If Stripe does not confirm, nothing changes and the next sweep tries again. If the customer has in fact paid, the plan is put back instead.
- Guarantee refund: only Stripe's "no such subscription" counts as already cancelled. Otherwise the customer is on Free, the id is kept, the existing critical alert is raised and the sweep tries the cancellation again. A renewal in between does not put them back on the paid plan; it raises `ended_plan_still_billing`.
- A new plan checkout closes the customer's older open plan pages. If two are paid anyway, one critical alert (`second_subscription`) names both. Nothing is cancelled or refunded.
- Before dunning starts the invoice is read again, and before a plan is applied the subscription is. A failed read fails the event, so Stripe sends it again. An automatic retry that finds the invoice paid counts as recovered.
- A past-due update no longer hands the paid plan back to an organization suspended for non-payment.
- The Stripe steps are shared with the erasure (`server/services/platformBilling.ts`).
- Carries the `tar` 8.1.9 security update that has its own pull request, so this one's security check can pass.
- The notes walk-through test counts its days from the lender's today. It counted from UTC's, so it failed every US evening.

**Proof.**
`tests/unit/planEndsForGood.realdb.test.ts` runs the real sweep, webhooks, refund and checkout on a real database with a stand-in for Stripe, including thirty days of sweeps. 46 deliberate breaks, all caught. Every lint and ratchet step of `npm run check` passes and the commit hook type-checked it. CI runs the rest.

**Left open.**
- Founder: what to do with the overdue invoice of a plan that has ended (void, write off or collect). It stays open in Stripe, and Stripe's own retry settings still apply to it.
- Founder: with two paid subscriptions, which one to cancel and what to refund.
- Founder: whether to refund a charge taken after a guarantee refund whose cancellation failed.
- Organizations the old sweep already gave a later end date keep it. The first date was overwritten.
- The support assistant can still copy a plan's status from Stripe by its own path, which skips these checks. The next sweep repairs an ended plan it leaves in dunning.
