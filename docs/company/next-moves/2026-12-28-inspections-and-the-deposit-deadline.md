## 2026-12-28 — A landlord can record an inspection, and the deposit deadline has one start date

**What was wrong.**

- Move-in and move-out inspections had routes and a page, and messages telling people to record one. No screen could make an inspection or open that page.
- The rent roll counted the deposit deadline from the lease's end date only. The stored deadline used the move-out inspection's date, even when the walk-through came weeks after the tenant left, which gave a landlord a later deadline than the law may allow.
- Changing only the notes on an inspection emptied its room list and photos.
- An inspection could carry any text as its date, a date that had not come, or a lease from another property. It recorded an internal user id as the inspector and never named the tenant, so it was missing from that tenant's data export.
- "Sign" buttons read as if the tenant or landlord had signed in the app.

**What changed.**

- Every lease that has started has an Inspections button on the Leases page: the ones on record, and a form to add one. Only rooms with a condition are saved, and no date or kind is filled in for you.
- The inspection page names the property and tenants, can be corrected, takes photos (stored in the organization's own space, shown through short-lived links) and shows exact cents. Amounts already worked out come back when it is opened again.
- One rule, `moveOutFrom` in `server/services/rental/depositClock.ts`, gives the day the deadline runs from: the earlier of the latest move-out inspection and the lease's end date. The stored deadline, the leases list and the rent roll all use it, and the rent roll says which record the date came from.
- Saving or correcting a move-out inspection updates the stored deadline at once.
- A correction changes only what was sent, and clears the signed marks because the signed copy no longer matches.
- The buttons now say "Mark signed on paper". Nobody signs in the app.
- Working out a deposit before the lease is ended says to end the lease first.

**Proof.** `inspectionRecords.realdb.test.ts` uses the real routes on a real database, with an upload held behind another one in progress. `inspectionScreens.test.tsx` and `rentMonthTwo.test.tsx` press the buttons on the real screens. 27 deliberate breaks each fail a test. 75 related test files (1,385 tests) pass.

Every lint and ratchet step of `npm run check` passes and the commit hook type-checked it. CI runs the rest.

**Left open.**

- An inspection, or one of its photos, can't be deleted from the page.
- An inspection recorded through the API without a lease shows on no lease.
- Deadlines stored before this keep their date until the lease's inspection or deposit is next saved. The rent roll shows the right one straight away.
