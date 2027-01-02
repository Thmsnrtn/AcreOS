## 2027-01-01 — A late fee is never a percentage of more rent than was billed

**What was wrong.** A late fee's percentage is taken of the rent for the month that is late. If a landlord added a rent increase for a month that had already been charged, the charge stayed at the old rent, as it should, but the suggested fee used the new one. On $1,000 billed and an increase to $1,500 added afterwards, a 10% rule suggested $150, above the 10% cap on what the tenant was asked for.

**What changed.**
- The percentage is taken of the rent for that month or the rent billed for it, whichever is lower, in the charge's own window, in the late-fee list and when the fee is applied.
- Other charges on a lease, such as a share of common costs, still use the month's rent.

**Proof.** `lateFeeOnTenantShare.realdb.test.ts` adds the increase through the real route after the month was charged, and checks the fee in all three places. 3 deliberate breaks were each caught by a test. The tests around it: 1569 passed. Every lint and ratchet step of `npm run check` passes and the commit hook type-checked it. CI runs the rest.

**Left open.**
- Adding an increase for a month already charged is still allowed, and nothing says that the month keeps its old rent.
