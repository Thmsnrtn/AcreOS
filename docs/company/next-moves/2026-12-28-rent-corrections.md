## 2026-12-28 — A rent charge can be voided, a late fee waived, and a missing deposit added

**What was wrong.** Each of these was checked on main first.

- A rent charge posted by mistake, or for a month after the tenant left, could never be taken back. It stayed in the balance, the aging and the rent roll. Only a payment could be voided.
- A late fee could be charged but never waived.
- A deposit left off a lease when it was written could not be added, so ending the lease showed no deadline for money the operator holds.
- "Clear it" on a deposit record also wiped the deductions worked out from a move-out inspection.
- A property marked sold keeps charging rent on its active lease, and nothing said so.
- Found on the way: a voided payment's leftover credit was still applied to the next month's rent. A $10,000 typo, voided, went on to pay February.

**What changed.**

- **Void charge**, on each row of a lease's ledger (`POST /api/rent-charges/:id/void`). It asks why. The row stays, marked "Voided", with what it was and the reason; its live amounts go to zero, so every total leaves it out. That month is not posted again by the nightly job or by hand.
- **Waive late fee**, on a row that has one (`POST /api/rent-charges/:id/waive-late-fee`). The rent stays. The same fee is not suggested again.
- **Money already paid on what was removed** goes back to the payment it came from, then to the lease's other open charges or credit, by the rule that was already there. Each payment still adds up to what was received. If the payments don't explain what the charge shows as paid, nothing is changed and it says so.
- **Voiding a payment** afterwards reopens only what is still charged. A voided payment's credit no longer pays the next month, and a renewal no longer counts it.
- **Add a deposit** (`POST /api/leases/:id/security-deposit`), on the lease's ledger and beside each ended lease with none. It never changes a deposit already recorded. On an ended lease it opens the record and works out the deadline from the same move-out date as before.
- **"Clear it"** keeps amounts that came from an inspection and puts back the refund the inspection worked out. Once someone records different amounts, they are no longer the inspection's, so clearing removes them too. The dialog says which it will do.
- **A sold property's lease** is named on Rent due, its ledger and the Leases page, with End lease. Rent still posts.
- All three new actions need an owner or admin, as voiding a payment does. Each void or waiver keeps who, when and why on the charge.
- Migration 0334 adds columns to `rent_charges` and `rent_payment_allocations`, and lets one payment have a second line on the same charge. No stored row changes.

**Proof.** 20 tests on a real database (`rentCorrections.realdb.test.ts`) and 10 on the pages (`rentCorrections.test.tsx`). Before the last one was written, the other 29 were run against main's code: 27 failed, 2 passed. 38 deliberate breaks were all caught, one of them only after a test was added for it (which payment gets a late fee's money back). 338 neighbouring test files were run (5,663 tests): four tests in three files failed, three on pinned shapes and one on a read order. Those were updated, dated, and pass. Type check: no errors. Test type errors: 148, as on main.

Every lint and ratchet step of `npm run check` passes and the commit hook type-checked it. CI runs the rest.

**Left open.**

- **For the founder: what a sale does to a lease.** Rent could stop, move to the buyer, or carry on. Today it carries on and the page says so. Ending the lease also starts the deposit deadline, as for a move-out, and nothing records a deposit handed to the buyer.
- A void can't be undone. A month voided by mistake can't be charged on that lease again. The dialog says so.
- A deposit amount typed wrong still can't be changed from the page, only added when missing.
- The deposit deadline is worked out only once a tenant is on the lease, as before.
