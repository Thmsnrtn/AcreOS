## 2026-12-28 — Autopay takes what is still owed, and a bounced payment is not counted twice

**What was wrong.** Six faults on notes the customer carries:

- Autopay took a whole installment even when part of it had already been paid by card, in the portal or by hand. The extra went to principal without anyone asking for that.
- When a bank payment was returned, reports that read only completed payments dropped the payment and still subtracted its negative row. $1,000.00 that never arrived showed as $1,000.00 less than the lender really received.
- The cash-flow forecast counted extra principal, refunds and payments taken back by hand as installments paid on time.
- A late fee recorded while a borrower had the portal open came out of their next payment first. A payment meant to bring the loan up to date then left its last installment unpaid.
- When the answer to a debit was lost (the server stopped, or the request timed out), the debit was written off without asking the processor. A debit the bank had taken was then never recorded, and a debit it had not taken was never tried again that month.
- A bank payment taken back after it had cleared was ignored, and so was a lender's own refund of one. Stripe reports both by payment intent, and the handlers looked only for a card checkout. The book went on showing the money, the lender wasn't told, and a borrower who had told their bank the debits weren't authorized went on being debited. A return that was booked left the due date where the payment had put it, so the retry never ran.

**What changed.**

- Autopay asks for the rest of the installment, plus the escrow and service fee as before. If payments already cover the installment, nothing is debited and the run says so. The same goes for less than 50 cents, the least the processor takes.
- The amount is worked out again after the debit is claimed and before it reaches the bank. If a payment landed in between, the claim is given back and the next run asks for the right amount. The amount is part of the processor key, so a changed amount never reuses one.
- When the debit settles, its escrow and fee are recorded as what they are, and the workflow event says the installment is paid in full rather than partial.
- A debit with no answer stays in flight, and the hourly run asks the processor whether it exists, on the lender's own account. If it does, it is followed and posted like any other. If it doesn't, the claim is given back and the month is tried again. If the processor can't be asked, nothing is decided. Claims under 30 minutes old are left alone, because the request may still be under way.
- A debit that couldn't be sent for a reason on our side (a rejected key, too many requests) no longer uses up the month.
- When the bank takes a cleared debit back, the payment comes out of the book, the installment is due again and autopay follows the return code: try again, or stop. If a later installment has been paid or a debit for one is on its way, the date stays and the lender is told one installment is owed.
- A borrower who tells the bank a debit wasn't authorized stops the debits at once, even while the dispute is open. The payment itself stays until the bank decides. Card chargebacks work as before: nothing is reversed automatically.
- A refund of an autopay payment comes out of the book like a card refund.
- The lender gets a push and an in-app message when a debit is declined or taken back, saying what the note does next. It uses the existing dispute switch, renamed "A borrower's payment is disputed or returned".
- A payment recorded by hand can't be reversed while a debit worked out from it is still on its way.
- One rule says which payments count: `shared/notes/countedPayment.ts`, and `server/storage/countedPayments.ts` for database reads. Every report, screen and email that adds up payments uses it, as do the late-fee checks. The forecast and the on-time streak use the same file's rule for installments.
- The portal's Pay buttons say which amount they pay. If it is no longer the amount due, no card page opens. The borrower sees the new amount and chooses whether to pay it.

No migration, and no stored rows were changed.

**Proof.** `tests/unit/autopayRemainder.realdb.test.ts` pays part of an installment on a real database, runs autopay with a stand-in processor and checks the loan ends exactly where one full payment leaves it. It also opens the portal's pay route after a new late fee. `tests/unit/returnedPaymentIsNotIncome.realdb.test.ts` puts a returned, a refunded and a reversed payment through the reports, the streak and the forecast. `tests/unit/paymentReadersCountOneWay.test.ts` parses the server and fails if any read of the payments table neither uses the rule nor says why it doesn't need to. On the old code 26 of these and the autopay and portal tests fail. `tests/unit/achDebitLookupLive.test.ts` pins which processor errors mean no and that the lookup finds this debit and no other. `tests/unit/autopayTakenBack.realdb.test.ts` sends returns, disputes and refunds through the real handlers. All 63 deliberate breaks are caught; one got through at first (a payment with no method recorded), so a case was added for it. 240 neighbouring test files pass, after four that pinned the old behaviour or an incomplete stand-in were brought up to date.

Every lint and ratchet step of `npm run check` passes and the commit hook type-checked it. CI runs the rest.

**Left open.**

- Less than 50 cents left on an installment can't be debited, so the note stays on that date until it is paid by hand.
- While a debit is unanswered, other payments on that installment are refused, as they are for any debit on its way. If the lender disconnects their Stripe account at that point, it can't be looked up and stays that way until they reconnect.
- Bank returns and refunds of autopay payments from before this were not booked, and nothing goes back for them.
- When the due date stays put after a return, the owed installment is only in the message to the lender. Late fees and the past-due count don't see it.
- A refund of an autopay payment doesn't move the due date back, the same as a card refund.
- Escrow and the service fee are only collected by autopay, so a month paid wholly by card collects neither.
- A late fee recorded while the card page itself is open can still leave a payment short. So can a card refund made while a debit is on its way.
- The old link-based pay route isn't checked for a changed amount.
- Two part payments still count as two in the forecast and the on-time streak, and a payment later refunded in full still counts as on time.
- `getCollectionRate` misses payments made on the last day of a month, and the payment calendar calls past days late without looking at payments.
