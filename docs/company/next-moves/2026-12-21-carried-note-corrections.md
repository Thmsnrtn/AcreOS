## 2026-12-21 — Extra principal, and taking back a payment recorded by hand

### What was wrong

- A lender carrying a note could not record extra principal. Every payment took a month's interest first and could move the due date, so on a $20,000 note at 10% a borrower who sent an extra $1,000 was shown owing more than they did.
- A payment typed in by hand could not be undone. A bounced check or a typo stayed in the balance, the due date and the yearly interest total for good.

### What changed

- **Extra principal.** Record Payment has a checkbox, off by default. Ticked, the whole amount reduces the balance. It pays no interest or late fee, counts toward no monthly payment, and moves no due date. More than the principal owed is refused. So is exactly the whole balance: that is a payoff, and is recorded as a regular payment so the interest since the last payment is settled too.
- **Reverse.** A payment recorded by hand has a Reverse button in the note's payment list, for owners and admins. The lender picks "Bounced" or "Entered by mistake". The payment stays, a matching negative row is added, both are marked Reversed, and the balance, due date, schedule, part-payment credit, late fee collected and status go back to what they were. No money moves and no email is sent.
- **Refused, with the reason:** a card or bank payment (refund it at the processor); a payment with a later one on top of it; a note whose due date was changed since (including by exactly one month, which the first version read as an installment this payment had paid), or that was closed some other way; and a payoff recorded before this change, because the note's earlier status was not kept.
- It runs through the same code as a returned bank payment. No migration.
- **Reports.** Both rows carry the payment's own date and the status `reversed`, so a report either skips both or adds them to zero, in every year. Five readers that ignored status now skip them. The borrower's next statement says "Payment reversed".

### Proof

- `carriedNoteCorrections.realdb.test.ts`: 28 tests on the real routes and a real database. The worked example is pinned: $20,000 at 10%, $500 a month, $1,000 extra on October 15 gives $313.82 of interest and a balance of $18,313.82 after December 1.
- `reversePaymentDialog.test.tsx`: 4 tests. `recordPaymentDialogSpeaks.test.tsx`: 12, two of them new.
- 20 mutations, each putting an old or wrong behaviour back. 19 went red at once. One stayed green (extra principal counted toward an installment), so a test was added, and it then went red.
- After the separate audit, two more mutations, both red: the one-month deferral above, and a later payment that carries an earlier date.
- Three existing tests were updated, none loosened: a mock that lacked the new error and result field, and two source registers that named the function the shared reversal code moved out of.

`npm run check`: every lint and ratchet step rc 0 on this tree, and the commit hook type-checked it. The full run, `check:tests` included, is CI's

### Left open

- The cash-flow forecast counts an extra principal payment as an on-time payment. It affects that forecast's risk figure only.

- Founder: should a borrower be able to mark a portal payment as extra principal? Should a prepayment move the due date? Neither was touched.
- A returned bank payment is still counted wrongly by reports that read only completed payments: the original drops out and its negative row stays. Only the 1098 knows to skip it. This was there before.
- Four of the five status-blind readers (two founder agents, the expansion scan and the customer letter) got the same one-line filter but have no test of their own; the weekly digest does.
- A late fee recorded because a payment really was late stays recorded after that payment is reversed. The amount the payment paid toward it is owed again.
- A payoff quote after extra principal works out interest since the last regular payment on today's balance, so the days before the extra principal are charged on the lower amount. It slightly favors the borrower.
