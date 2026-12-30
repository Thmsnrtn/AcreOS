## 2026-12-28 — A landlord's rent roll brings its state, deposits and lease dates

**What was wrong.**

- The import screen always started on Texas. The state sets the late-fee and deposit rules on every lease it creates, so a landlord elsewhere who did not notice got the wrong ones.
- Every tenant was charged the current month in full, and the screen did not say so. A building bought after the seller had collected the rent had every tenant called late the next morning.
- The server takes deposits, lease dates, emails and phone numbers. The screen could only read a label, a name and a rent, so every imported lease had a $0 deposit and no end date.
- A row with a missing column was read as a tenant paying $0, and a second tenant on one unit was left out without a word.

**What changed.**

- The state starts as the property's own, and is blank when the property has none.
- The screen asks whether this month's rent has already been paid, and does not import until that is answered. "Yes" keeps the month on each ledger as a voided charge: nothing is owed, no job posts it, and one tenant's can be charged again on the Rent roll.
- Rows can carry nine columns, copied from a spreadsheet or typed with commas. The last five can be left off. Dates can be written 8/31/2027, and "MTM" means no end date.
- Each row is shown as it was read before anything is sent. A row that does not fit is refused by line, with the reason.
- A lease whose end date has passed is marked before the roll is sent, with what to write if the tenant stayed on. It comes in as a past lease and is never charged.
- The result says how many leases were charged this month's rent, and why any others were not.

**Proof.** `padInventory.test.ts` covers the columns, `rentRollImportDates.realdb.test.ts` drives the real route on a real database, and `rentalLeadPaintAndStays.test.tsx` runs the real screen. Eighteen deliberate breaks each fail a test. Every lint and ratchet step of `npm run check` passes and the commit hook type-checked it. CI runs the rest.

**Left open.**

- One answer covers the whole roll. A mixed building needs the odd tenants corrected on the Rent roll.
- The deposit on the lease is what the roll says. Nothing checks that the seller handed it over.
- The server still charges the month when a caller does not say. Only this screen calls it.
