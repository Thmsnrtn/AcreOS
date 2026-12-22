## 2026-12-21 — Entering a sitting tenant no longer posts years of rent, a stay's payout counts on the T-12, and the lead-paint rule can fire and be cleared

Rental hunt findings 2, 5 and 6. Built on `2026-12-21-end-and-renew-a-lease.md`: this branch includes that pull request's commits until it lands. Land it first.

### What was wrong

- **Years of false arrears overnight.** A landlord who entered a sitting tenant with their real start date woke up to every month since then posted as owed and called late. Nothing in the product could remove them.
- **A short-term rental looked like it earned nothing.** The T-12 read only rent payments, so a property with thousands in recorded stay payouts showed $0 income and a loss. Pax repeated it.
- **The lead-paint rule never fired.** Nothing a customer could reach recorded the year a home was built. If a lease was refused for it, no screen could confirm the disclosure, so the lease stayed a draft.

### What changed

- **The daily job** posts a lease from the month it was entered in AcreOS, or from the first month already on its ledger.
  - A lease that starts after it was entered posts from its start, as before.
  - A renewal counts back to the lease it renewed, so a renewal recorded a month or two late loses nothing and doubles nothing.
  - Rent already on a ledger is untouched. No migration.
- **The operator is told** in one sentence when a lease with an earlier start is created, activated or renewed: which month AcreOS posts from, and which months it does not.
- **Earlier months stay on Rent due.** They used to vanish from that card as soon as one month was posted. They are now listed apart, with a "Post from" month, so someone two months behind gets two charges and not fifty. One lease at a time. An imported rent roll does not offer the seller's months.
- **Pax** posting scheduled rent follows the same floor and says so.
- **The T-12** shows each checked-out stay's recorded payout, by check-out date, on its own line beside long-term rent. Total income and NOI include both. Cancelled stays are out. Stays with no payout recorded add nothing and are counted in a sentence, and so are stays past their check-out date that were never marked checked out (imported stays arrive as "booked"). Pax reads the same figures and says the same.
- **Year built** is asked for on the New lease form (optional) and saved to the property. Left blank, the lease goes ahead and the page says the lead-paint rule could not be checked; a draft on such a property has a place to add the year.
- **A home built before 1978** now opens the existing disclosure confirmation when a lease is activated or renewed. The words are the refusal's own. Correcting a year also corrects the stored lead-paint answer, which used to keep the old one.

### Chosen defaults, founder can change

- Rent is posted from the month a lease was entered. That month is posted even if the tenant already paid it, and shows as owed until the payment is recorded.
- Stays count at the recorded net payout, dated by check-out, because no payout date is recorded. The payout is what the channel paid out, so it can include cleaning fees and lodging tax.
- An unknown year built does not block a lease.
- A confirmation given while renewing is recorded on the renewal, not on the old lease.
- A commercial account is not asked for the year built.

### Proof

- `tests/unit/rentStartsWhenYouDo.realdb.test.ts`: 16 tests on the real routes, the real daily job and a real database.
- `tests/unit/rentalLeadPaintAndStays.test.tsx`: 11 tests on the real Leases page and T-12 tab. One more on the real Rent roll page.
- 28 mutations across the three fixes. Each turned a test red and was then restored.
- Added for the audit of #1627: a tenant who still rents another unit stays active until their last lease ends. Goes red without that rule.
- New and neighbouring tests, including the buy-and-hold journey: 245 files, 4,030 passed, 1 skipped, 0 failed.
- `leaseEndAndRenew.realdb.test.ts` now enters its leases on the first of the year it tests, because the daily job depends on when a lease was entered.
- `npm run check`: every lint and ratchet step rc 0 on this tree, and the commit hook type-checked it. The full run, `check:tests` included, is CI's

### Left open

- **Arrears already posted by the old behaviour** stay on those ledgers. There is still no way to void a rent charge.
- **The first press of Post on Rent due**, before the daily job has run, still offers the whole tenancy by default, as it did. The "Post from" choice is there too.
- **An imported rent roll** still makes active leases with no lead-paint check. Recorded in the statute register, unchanged.
- **AcreOS does not check that a disclosure file exists.** It records that the operator confirmed it.
- **The support agent's description of its performance tool** still says the T-12 is rent received. Its answers already include stay payouts, because it calls the same function. That file is being worked on in another lane, so the one-line wording change is left to it.
- **Legal review.** The lead-paint wording is unchanged in substance and still unreviewed.
