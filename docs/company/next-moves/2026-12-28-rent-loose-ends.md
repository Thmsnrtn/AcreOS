## 2026-12-28 — Three rental corrections a landlord could not make

**What was wrong.**

- Voiding a rent charge was final. The month could never be charged on that lease again, so a mistaken void left the tenant owing nothing for it.
- A deposit amount typed wrong could not be changed on any page. `PATCH /api/leases/:id` did accept a new amount, even after the deposit was returned, from any role, and left the deposit record holding the old one.
- A rent-roll import makes leases active straight away, so they never met the lead-paint check a lease entered by hand has to pass. Nothing said so.

**What changed.**

- A voided month has a "Charge again" button on the lease's ledger, for owners and admins. The landlord gives the amount. The same row is put back in use, because a lease can have only one charge per month, and the note on the row keeps each void: what it was, why, and when. Credit held on the lease is applied as usual. The daily job still never posts a voided month by itself. It is refused when the lease was renewed and the newer lease charges that month.
- The deposit amount can be corrected from the lease's ledger and from the deposit deadline card. The lease and the deposit record change together, the deadline stays, and an undelivered letter with the old amount is taken back, and one being written at that moment is not saved. It is refused, with the reason, once the deposit is returned, itemized, has amounts kept, or was worked out from a move-out inspection. The lease edit route follows the same rule, and needs an owner or admin once the lease is past a draft. Turning a lease back into a draft needs the same role.
- The import result lists the active leases it made that still need the lead-paint disclosure, or says the rule could not be checked because no year built is recorded. Nothing is blocked. On the Leases page every active lease that needs the disclosure and has none confirmed is marked, with the same confirmation the activation step uses.
- The notes walk-through test counts its days from the lender's today. It counted from UTC's, so it failed every US evening.
- Carries the `tar` 8.1.9 security update that has its own pull request, so this one's security check can pass.

**Proof.** The real routes on a real database: `rentCorrections.realdb.test.ts` and `rentRollEndedLeaseIsNotOccupied.realdb.test.ts`. The real pages: `rentCorrections.test.tsx` and `rentalLeadPaintAndStays.test.tsx`. Each fix was broken on purpose and a test failed each time. Every lint and ratchet step of `npm run check` passes and the commit hook type-checked it. CI runs the rest.

**Left open.**

- A deposit worked out from a move-out inspection stays locked, and there is no control to redo that working out with a new amount. Reconciling an inspection does not lock the deposit, so one done at the same instant as a correction could use the old amount.
- The pet deposit still has no control on a page.
- An active lease on a property with no year built is only told about at import. Its row is marked once a year before 1978 is recorded.
