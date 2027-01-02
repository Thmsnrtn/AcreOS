## 2027-01-02 — Rent for part of a month can be charged at the amount agreed

**What was wrong.** RangeMeridian doesn't work out rent for part of a month, and it had no way to charge one by hand. When a lease started on the 15th and the tenant paid the $548 agreed for those days, the payment found no charge, was held as credit, and came off the next month's rent. That month then showed $452 owed instead of $1,000. The same happened in the month a tenant left.

**What changed.** An owner or admin can now post rent for a lease's part first month and part last month, at the amount they type. It is an ordinary charge on the lease's ledger: payments, late notices, statements, voiding and waiving treat it like any other, and the nightly job leaves the month alone. Money already held as credit on the lease goes to open rent, oldest first, so it pays the part month first. No amount is ever worked out, filled in or suggested. The only figure shown is the most it can be: a full month's rent, less anything a renewal's other lease already charges for that month.

The button is on the Rent roll, under Rent due and in the lease's ledger. When you type a payment and a part month has no charge yet, the page says so before the payment is recorded. Pax stops and says the same. It is due on the lease's due day, or the day the lease starts or ends if the due day falls outside it. A lease a housing authority pays part of asks for both parts. The last part month can be posted once it has begun.

Posting a part month from before a lease was added does not make the nightly job post all the months since.

**Proof.** Tests on a real database go through the real routes: start on the 15th, $548 agreed and paid, and the next month shows $1,000 owed. They also cover two people posting at once, held credit, voiding and charging again, a lease that has ended, a renewal part-way through a month, and every refusal. Page tests cover the three places the button appears. The tests around it: 3992 passed. Every lint and ratchet step of `npm run check` passes and the commit hook type-checked it. CI runs the rest.

**Left open.** Where a payment for a part month already went to a later month, posting the part month does not move it. The total owed is right, but the later month still shows the payment. Voiding that payment and recording it again puts it on the part month. If a lease's dates change so the month is no longer a part month, the charge stays as it was and the ledger says how to charge the whole month.
