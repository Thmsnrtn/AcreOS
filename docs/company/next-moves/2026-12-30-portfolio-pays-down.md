## 2026-12-30 — Portfolio pays its notes down, and shows the ones a customer bought

**What was wrong.** Finance > Portfolio worked out the next 12 months from today's balance and never reduced it: a note with $500 left at $300 a month was shown as $3,600 to come. The Forecast tab paid the same note down, so the two disagreed. "Cash-on-cash return" was everything ever collected, principal included, over the loan amounts: 120% on an ordinary five-year loan. "Annual yield" was all interest ever collected over every loan ever made, whenever it was made, so it was not a yield either. A customer whose notes were all bought saw $0 and "No notes", and Forecast told them they had no active notes. When a read failed, the top of the page said so and everything below it still read $0.

**What changed.**
- One pay-down (`server/services/notes/upcomingInstallments.ts`, whole cents, split the way a posted payment is) now feeds both tabs. Payments stop when a note is paid off or matures.
- A balance still owed at maturity is stated beside the 12-month total, not counted as monthly income. A late note picks up at its next due day on what it still owes. A payment smaller than the interest brings in only the payment.
- "Payments remaining" and "Expected interest remaining" come from the same pay-down, and show a dash if a note would never be paid off.
- "Cash-on-cash return" and "Annual yield" are gone. The page says what was lent, and what principal and interest has been collected so far, as an amount and a percent of the amount lent.
- Portfolio shows the acquired book on its own line with a button to those notes. With only acquired notes, the figures for the customer's own loans give way to it.
- Forecast says acquired notes aren't in it, and so does its "nothing to forecast" message. With only acquired notes it says that instead of $0.
- A failed read on Portfolio, or of the high-risk list on Forecast, shows an error rather than zeros.
- The portfolio PDF called the average note rate a "Cash-on-Cash Return". It is now labelled as the note rate.

**Proof.** `portfolioPaysNotesDown.realdb.test.ts` asks the real route and the real forecaster about the same nine kinds of note and compares every month. `portfolioShowsTheAcquiredBook.test.tsx` renders both tabs. `upcomingInstallments.test.ts` covers interest-only, balloon, late, matured, zero-interest and underpaying notes. Sixteen deliberate breaks each fail a test. Every lint and ratchet step of `npm run check` passes and the commit hook type-checked it. CI runs the rest.

**Left open.**
- Portfolio's 12 months start next month, so a payment still due this month is taken off the balance and not shown there. Forecast starts with this month.
- Forecast weighs each payment by how the borrower has paid and Portfolio shows the scheduled amount, so for a borrower who pays late Forecast's figure is lower.
- Forecast still counts "Try with sample data" notes; Portfolio leaves them out.
- The portfolio PDF counts every note, paid off or not, in its monthly income, and leaves out acquired notes. No screen links to it.
