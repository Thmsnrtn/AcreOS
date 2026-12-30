## 2026-12-30 — When a plan ends with a bill unpaid, the bill is written off

**What was wrong.**

- A customer who was behind on payment and cancelled kept the plan until the end of a period they had never paid for, and the unpaid bill stayed open.
- When Stripe's card retries run out it cancels the subscription and leaves the bill open. We moved the customer to Free and left that bill as it was.

**What changed.**

- The founder's rule: the plan ends, the unpaid bill is written off, the card is not tried again, and the customer is on Free with their data kept. `server/services/planEndWriteOff.ts` does it for every way a plan ends: our Cancel button, Stripe's billing portal, Stripe ending it, our own last dunning step, and a guarantee refund.
- Behind on payment, Cancel ends the plan at once. Paid up, nothing changes. Someone whose paid period has only a failed bill for a mid-period change also keeps the period they paid for.
- Only open bills of the subscription that ended are touched. The subscription is ended first, because writing a bill off first makes Stripe call the plan paid up again.
- The move to Free does not wait for Stripe. A write-off Stripe did not confirm stays on a list and the dunning sweep tries it again.
- If the card clears at the same moment, or a written-off bill is paid later, the founder gets one critical alert. Nothing is refunded or restored automatically, except after a guarantee refund: that payment is given back on its own, as the overlap refunds change does.
- The cancel dialog says which of the two will happen, with the amount, before the customer confirms. If Stripe can't say, it spells out both.
- Our retries and the founder's retry button refuse a written-off bill. The alerts about the missed payment close. A customer who subscribes again starts clean.
- Each write-off is one line in the activity log. No income entry is made or reversed: income is booked only when a bill is paid.
- Stripe telling us twice that a plan ended now gives one history row and one email.

**Proof.**

`planEndWriteOff.realdb.test.ts` runs the real cancel route, webhook handlers and sweep on a real database with a fake Stripe: events twice, late and at once, Stripe failing, and the card clearing in between. `cancellationDialogSaysWhatHappens.test.tsx` reads the dialog. Thirty-one deliberate breaks each fail a test.

Every lint and ratchet step of `npm run check` passes and the commit hook type-checked it. CI runs the rest.

**Left open.**

- Plans that ended before this change can still have an open bill in Stripe. Nothing goes back for them.
- `server/ai/supportAgent.ts` copies plan status from Stripe its own way and has its own payment retry. Neither knows about write-offs.
- Deleting an organization keeps its own rule: collection is turned off and the bill is not written off.
- A period-end date the founder sets through the founder chat is kept, even for a customer who is behind.
- Which events the platform webhook receives is set in Stripe, not in code. This needs only the ones already handled: subscription updated and deleted, and invoice paid.
