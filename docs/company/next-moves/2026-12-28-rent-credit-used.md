## 2026-12-28 — A tenant's credit is used when a payment comes off the ledger

**What was wrong.** A tenant can have credit: money already received that no month needed yet.

- When a payment was voided, or refunded in Stripe, the month it had paid was owed again, but credit from the tenant's other payments stayed where it was. A lease could show $500 of credit beside $1,000 owed, be called late and be offered a late fee, until the next month's rent was posted.
- Two people working on one lease at the same moment could strand credit the same way: a payment recorded while a voided month was being charged again did not see that month. Charging one month again while another was being voided could fail with an error, and work when tried again.

**What changed.**

- After a payment is voided, or a card refund is booked, credit the tenant already has goes on what is owed, by the rule the other corrections use: oldest credit first, onto the oldest open month, rent before late fees. A month under a notice to vacate is still left for the operator.
- The message after a void says how much credit was used.
- Everything that moves money between a lease's payments and its charges now locks the lease first (`lockRentLedger`), so two such changes run one after the other. That covers recording a payment by hand, by Pax or by card, voiding or refunding one, voiding a charge, waiving a late fee, charging a month again, and the scheduled posting's use of credit.
- After a part refund, what is left of the payment still goes back on the months it had paid, and on no other. Only credit then moves on. The test that pinned that credit as staying held is rewritten, with a dated note.

**Proof.** Six new tests and one rewritten on a real database (`rentCorrections`, `rentMoneyBack` and `rentCreditApplies`, all `.realdb.test.ts`). The two about working at the same moment hold the lease, check that both requests are waiting, and run in both orders. Nine deliberate breaks were all caught, the last only after a test was added for it.

Every lint and ratchet step of `npm run check` passes and the commit hook type-checked it. CI runs the rest.

**Left open.**

- Credit already held beside owed rent is used the next time that lease has a charge posted or a correction made. Nothing goes through old leases.
- Adding a late fee doesn't use held credit by itself. The next posting or correction does.
