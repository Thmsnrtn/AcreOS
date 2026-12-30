## 2026-12-28 — A bought note closes when its balance is paid, whatever the payment is called

**What was wrong.**

- Only an entry recorded as "Payoff" closed a bought note. When a last regular payment, an extra-principal payment or money already held cleared the balance, the note stayed open at $0. The nightly check then marked its next month missed, told the team, and could start an automation written for missed payments. The borrower owed nothing.

**What changed.**

- Any payment that clears an open note's balance closes it as paid off. Nothing is due after it, and the team gets the same "paid off" notice a payoff sends. A last regular payment still counts as the month it pays, so the on-time run keeps it.
- If that payment bounces, the note opens again where it stood before it. This works from what each payment recorded when it was posted, not from what it was called.
- A sold, foreclosed or written-off note keeps its status when money comes in on it.
- The nightly check no longer calls a note with nothing owed late. One already marked late at $0 is set back to performing with nothing due.
- The payment form says before you record it that a payment will close the note, and the confirmation says it did.

**Proof.**

- `boughtNoteBounceAndPartials.realdb.test.ts` runs the real route and the real nightly check on a real database: each way of making the last payment, each of them bouncing, and an earlier payment bouncing after the note closed. `acquiredNoteAging.test.ts` and `boughtNotePaymentModal.test.tsx` cover the nightly rule and the form. Eight of the new tests fail on the old code.
- 15 deliberate breaks in the new code were each caught by these tests.
- The 739 test files that name a changed file, or are on the list of whole-repo checks, pass (10,448 tests).
- Every lint and ratchet step of `npm run check` passes and the commit hook type-checked it. CI runs the rest.

**Left open.**

- A note already sitting open at $0 stops being chased but is not marked paid off. Nothing on its record says which payment settled it.
- Closing a note does not touch money still held on it or late fees still owed. Both stay on the note's record.
