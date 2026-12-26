## 2026-12-21 — A quoted payoff pays the note off, part payments add up, and autopay takes only what is owed

### What was wrong

- **Paying the quoted payoff did not pay the loan off.** The quote counted interest by the day; recording the payment always took a full month's. On $10,000 at 12%, a borrower who paid the quoted $10,032.88 ten days in was left owing $67.12, and the loan stayed open. At 45 days the exact quote was refused as "more than the payoff".
- **An installment paid in two halves never counted as paid.** Each half was charged a full month's interest and the due date did not move, so the borrower read as late.
- **The last autopay debit took a full payment however little was left.** With $67.12 owed, $500.00 was debited, and nobody was told about the difference.
- **Autopay collected the service fee and tax escrow, then credited them to the borrower's principal.**

### What changed

- One function (`server/services/notes/servicedPaymentAllocation.ts`) decides what a payment pays for. It uses the payoff quote's own derivation for the day the money was received, under the note's row lock. The lender's "more than the payoff" refusal is now that same calculation, not a copy of it.
- Money that covers the quoted payoff settles the note with the quote's interest and any late fees in the quote.
- When the two interest rules differ:
  - Daily lower than monthly (paid early): the daily figure is the payoff. Money above it is reported as left over. The last scheduled installment still pays a month's interest.
  - Daily higher than monthly (more than a month since the last payment): balance plus a month's interest still closes the note, as before. Money between the two totals is recorded as interest.
  - An amount between the two is never refused.
- Part payments against one due date add up. The month's interest is taken once. The due date and schedule are written with the balance, in one step under the lock; they were a second write after it, which let two payments arriving together move the note to the same month.
- One rule (`shared/notes/installmentDue.ts`) caps an installment at the balance plus a month's interest. The autopay debit, the portal's "Amount due" and the monthly statement all read it. A note with nothing left is debited nothing, and the portal's Pay buttons are off.
- An autopay settlement records the service fee as a fee and escrow as escrow (`tax_escrow_balance` goes up), and a bank return takes every part back out. Money that could not be applied is reported to the lender and the borrower, as a card payment's already was.

### Proof

- `servicedPayoffAndPartials.realdb.test.ts`: 45 tests on a real Postgres. The real quote is posted through the real `POST /api/payments` handler and the card path at 0, 1, 10, 30, 31, 45 and 200 days, at midday and late evening in the lender's zone; plus concurrent payoffs, halves and settlements.
- `servicedPaymentAllocation.test.ts`: 16 tests, including 20,000 generated payments and 20,000 generated debits whose parts always sum to the amount.
- `borrowerPortalAmountDue.test.tsx`: 4 tests rendering the real portal page.
- Thirteen mutations, one old behaviour put back at a time: all thirteen went red. Two were green at first; the tests were strengthened until they failed.
- Neighbour tests: 116 files, 1,785 tests, all passed (these three files included)
- `npm run check`: every lint and ratchet step rc 0 on this tree, and the commit hook type-checked it. The full run, `check:tests` included, is CI's

### Left open

- **Founder:** should the service fee be billed to the borrower at all? Autopay bills it, the card path does not, and the cash-flow forecast treats it as the lender's cost. Not changed.
- **Founder:** a note more than a month behind can still be closed for the balance plus one month's interest, which is less than the quote. That is how it worked before.
- Loans already affected are not repaired: residues left by past payoffs, months charged interest twice, and service fees or escrow credited to principal.
- If half an installment is paid by card and autopay then runs, the debit is still the full installment. The extra goes to principal.
- A lender who refunds only the left-over part of a card payment still has the refund reversed in proportion across principal and interest (`deriveRefundReversals`).
- A late fee recorded after the day a payoff was received stays owed on the paid-off note until the lender waives it.
