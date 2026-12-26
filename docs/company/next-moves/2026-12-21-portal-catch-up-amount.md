## 2026-12-21 — A borrower several payments behind can see and pay all of it

**Before.** The borrower portal showed one payment plus late fees as "Amount due", however many payments were due. A borrower three behind paid $500 and was still two behind. The posting has moved a loan past every payment a lump sum funds since #1330, so only the portal was missing the figure.

**Two more things were wrong with that figure.**

- **A part payment was ignored.** The posting counts $200 already paid toward the open payment. The portal still asked for the whole $500.
- **Near the end of a loan a part payment could be counted twice.** The statement's past-due total took it off a figure already capped at the balance, and the balance already shows it. With $510.00 left, $300 paid and $200 still owed, the capped figure was $217.25 and taking $300 off it gave nothing.

**What changed.**

- The server works out what the portal asks for (`server/services/borrower/portalAmountDue.ts`) and sends it with the loan: one payment, what part payments already covered, and, when more than one payment is due, all of them. Late fees are in both amounts.
- Payments are counted through the lender's own calendar day, by the same function the posting uses to move the due date (`installmentsDueBy`).
- `installmentsDueCents` takes the part payment before it applies the cap. The statement's past-due total uses it too.
- Opening the portal on a loan with a payment due first records any late fee whose grace has passed, as the payoff quote does. The posting records it anyway. Without this step the amount shown was short by that fee, and paying it left one payment unpaid.
- With several payments due the portal labels the first figure "One payment", states how many are due and what brings the loan up to date, and offers a button for each amount. With one due it reads as before.

**Tests.** `portalAmountDue.test.ts` (6), four new cases on the real page in `borrowerPortalAmountDue.test.tsx`, and one on a real database in `lumpSumAdvancesDueDate.realdb.test.ts`: pay the amount the portal shows, and nothing is due. `borrowerPayoffQuoteRoute`, `borrowerPortalAllowlist` and `borrowerPortalStaysSignedIn` are updated to the new field, each with a dated note. Each of these turned a test red: ignoring the part payment, taking it off after the cap, leaving late fees out of the total, the catch-up button charging one payment, and naming the amount before fees are current.

`npm run check`: every lint and ratchet step rc 0 on this tree, and the commit hook type-checked it. The full run, `check:tests` included, is CI's

**Left open.**

- The autopay debit still takes a whole payment when a part of it is already paid.
- A fee recorded between opening the page and paying is taken from a catch-up payment, which then falls one payment short.
