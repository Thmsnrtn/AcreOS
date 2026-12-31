## 2026-12-31 — A charge that two refund rules reach goes back once, whole

**What was wrong.**

- A guarantee refund ends a plan, Stripe charges it again, and the customer has bought a new plan. Two rules then reach the same charge: "charged after a refund" owes all of it, "two plans at once" owes the part that overlaps.
- If the overlap was worked on first, most of the charge went back and the last cents went to the founder's queue. Approving that was refused, because a charge gets one refund.
- Over $500 it was worse: the part could go out on its own while the whole waited for the founder.
- The same shape existed between an overlap and the customer's own refund request, and for a request on a charge that was already part refunded.

**What changed.**

- The overlap rule now sees when a charge was taken after a guarantee refund ended that plan. It asks for the whole amount under that rule, so both rules ask for the same refund (`server/services/refunds/openCorrections.ts`).
- One refund per charge, the $500 limit, the daily pause, one email per refund and the Stripe keys are as they were.
- While another request for the charge is open, no second one is made: the first one's outcome is the answer. A customer's own waiting request is therefore decided first. If the founder approves it, the whole charge goes back. If not, the overlap goes back on its own.
- A waiting refund that can no longer be sent closes itself, with its alert (`correctionRefund.ts`).
- Where a request still can't be sent, the item says so, names the charge to refund in Stripe and says how to close it. Closing one whose charge was refunded in Stripe tells the customer that, not that we refused.
- A request that stopped half way can now be closed with what Stripe shows. Before, nothing could close it.
- A plan bought after an old guarantee refund is no longer taken for the plan that refund ended. If it had ended and our record still named it, every charge on it could have been refunded.

**Proof.**

`overlapRefunds.realdb.test.ts` runs the real webhook on a real database with a fake Stripe: both orders, repeats, events at the same moment, Stripe failing in between, over $500, refunds paused, and the founder saying yes and no. Sixty seeded random runs compare every charge with a refund worked out separately in the test. Nineteen deliberate breaks each fail a test.

Every lint and ratchet step of `npm run check` passes and the commit hook type-checked it. CI runs the rest.

**Left open.**

- A request can still need Stripe by hand when the customer asks for a refund of a charge that was already part refunded, when a charge is disputed, or when someone refunds part of it in Stripe while ours waits. The item says what to do.
- A charge from before the guarantee refund (extra seats, for example) gets its overlap back only if the old plan was still running when we saw the new one. If the late charge was dealt with first, the old plan is already ended and that part is not refunded. This was so before.
- The alert about a bill paid after its plan ended says nothing was refunded. If an overlap refund of that same bill follows, the alert is not updated.
