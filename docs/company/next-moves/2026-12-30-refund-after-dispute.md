## 2026-12-30 — Never more off the book than the borrower paid

**What was wrong.**

- After a lost card dispute was taken off the book (#1751), a refund notice heard of later still came off in full on top of it. $700 could come off a $500 payment. The same could happen when the two arrived at the same moment.

**What changed.**

- The step that posts refunds and lost disputes locks the note first, adds up what already came off that payment, and stops at what is left. The last part comes off as exactly the principal, interest and fees that remain.
- A refund after a dispute for only part of the payment is still booked in full when there is room for it.
- If refunds took the rest while the lender was clicking "Take it off", the lender is told nothing is left to take off.

**Proof.** `carriedNoteCorrections.realdb.test.ts` drives the real route and the real refund handler on a real database, one after the other and eight times at the same moment. Four deliberate breaks each fail a test. Every lint and ratchet step of `npm run check` passes and the commit hook type-checked it. CI runs the rest.

**Left open.**

- A payment where too much already came off is not corrected. Only test notes can have one today.
