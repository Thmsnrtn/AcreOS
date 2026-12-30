## 2026-12-28 — A lost card dispute can be taken off the book

**What was wrong.**

- When a borrower disputed a card payment and the lender lost, Stripe took the money back and we told the lender to review the payment. There was no way to act on it. The reverse button is only for payments typed in by hand, and Stripe cannot refund money it has already returned.
- So the note kept a balance that was too low, and the interest stayed in the year's Form 1098 figures.

**What changed.**

- A payment whose dispute was lost has a "Take it off" button in the note's payment list, for the owner and admins. The notice about the lost dispute says where it is. Nothing comes off by itself: it is still the lender's decision.
- It posts the way a card refund does: a negative row dated the day the dispute closed, the principal back on the note, the interest off that day. It works with later payments on top of it, and it reopens a note the payment had paid off.
- Only what the bank took comes off. Refunds already on the book count first, a second click changes nothing, and a refund that arrives later is still booked in full.
- The payment list says why a refunded or disputed amount went back.

**Proof.** `carriedNoteCorrections.realdb.test.ts` drives the real route and the real refund handler on a real database. `reversePaymentDialog.test.tsx` runs the real list and dialog. Fourteen deliberate breaks each fail a test. Every lint and ratchet step of `npm run check` passes and the commit hook type-checked it. CI runs the rest.

**Left open.**

- The note's due date does not move, as with a card refund. The dialog says so.
- A dispute closed in a later year than the payment is reported as a refund of interest in that later year, by the rule card refunds already follow. A tax reviewer should confirm it for disputes.
- Stripe's dispute fee is not recorded.
