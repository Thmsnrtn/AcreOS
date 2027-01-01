## 2026-12-31 — Rent money: who is asked for what, and mistakes that can be undone

**What was wrong.** Five places in rentals asked for, or showed, the wrong money.
- The card link on a Section 8 lease asked the tenant for the whole balance, the housing authority's share included.
- Overlapping sales reports were added together, so a quarter plus the full year doubled a store's sales. A report could not be removed.
- A shared-cost (CAM) pool's "Gross-up %" adds that percent. Typing the 95 from "grossed up to 95% occupancy" nearly doubled the bill, and the pool could not be deleted.
- A payment covering three months showed its full amount under each month. Money held as credit had no Void button.
- Utility bill-back took whole-cent rates only, and its button was off without saying why.

**What changed.**
- **Card link.** The server works out the tenant's own unpaid share and asks for that, never more than the balance. The amount is in a box the landlord can change first, with a sentence saying how much is the housing authority's. A lease with no subsidy works as before.
- **Who paid.** A payment is the housing authority's only if it was recorded that way. Every other payment counts as the tenant's, which asks the tenant for the least. If a charge has no recorded split, the landlord has to enter the amount.
- **Sales reports.** One that shares a day with another is refused, naming the clash, on the screen and through Pax. Sending the same period again still corrects it. The result lists the reports counted and those left out. Reports that already overlap give no amount until one is removed. A report can be removed unless percentage rent was charged for its months.
- **CAM pools.** The label says the percent is added to the costs, with a worked example and the pool's total before saving. 70 or more needs a confirmation, on the server too. Stored values mean what they did. A pool can be deleted if no statement was made from it. Otherwise the refusal names the leases whose statements to delete first, and there is a button for that.
- **Tenant ledger.** Each month shows the part of the payment applied to it, and the whole payment when that is bigger. Credit has the same Void as other payments, with the same rule for card payments.
- **Utility rates.** Up to six decimals of a dollar, worked out in whole numbers and rounded once per pad. The total is the sum of the pads. New statements print the rate; saved ones are unchanged. The form says what is missing.

**Proof.** New tests drive the real routes on a real database (`commercialMistakesCanBeUndone.realdb.test.ts`, `rentCheckoutLink.realdb.test.ts`) and the real screens (`rentLedgerMoneyLines.test.tsx`, `commercialPanel.test.tsx`, `utilityBillbackDialog.test.tsx`). Forty deliberate breaks each fail a test; one was missed at first, and the check that catches it was added. The tests around it: 2116 passed. Every lint and ratchet step of `npm run check` passes and the commit hook type-checked it. CI runs the rest.

**Left open.**
- A percentage late fee is still worked out on the whole rent, the housing authority's share included.
- A housing authority payment recorded as the tenant's counts as the tenant's, so the link asks for too little until it is voided and recorded again.
- Nothing in the product posts percentage rent or CAM to the ledger, so "already billed" can only see charges and statements kept here, not an invoice sent some other way.
- A deleted statement the tenant already has must be withdrawn by the landlord. The confirmation says so.
- A pool still can't be edited, only deleted and added again.
- Anyone on the team can remove a report, statement or pool, as with expenses today.
