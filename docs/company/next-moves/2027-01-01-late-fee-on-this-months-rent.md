## 2027-01-01 — A suggested late fee uses the rent for the month that is late

**What was wrong.** Most states cap a residential late fee at a percentage of the rent. The suggestion, and the check when you charge one, used the rent the lease started at. After a scheduled increase the suggestion was too low. After a scheduled decrease it could be more than the rule allows.

**What changed.**
- The percentage is of the rent for the month the charge is for, with any scheduled changes counted. The suggestion on a charge, the list of late charges and charging the fee all use it.
- The list reads the scheduled changes once, however many charges are on it.

**Proof.** Real routes and database: one lease with a rent rise in March and a cut in May, charged in January, March and May, gives three different fees, and the charge, the list and the ledger agree on each. 4 deliberate breaks were each caught by a test. The tests around it: 1616 passed. Every lint and ratchet step of `npm run check` passes and the commit hook type-checked it. CI runs the rest.

**Left open.**
- Fees already charged are not changed.
- A commercial lease's late fee comes from its own terms and the unpaid balance, so it was not affected.
