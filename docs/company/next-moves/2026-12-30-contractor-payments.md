## 2026-12-30 — A payment to a contractor can be recorded, and the 1099-NEC total is real

**What was wrong.**
A fix-and-flip customer who paid a roofer $8,000 had nowhere to record it. The Contractors page showed $0 for the year, $0 lifetime and "below current threshold" for everyone, always. It also said a tax ID could be added later, and nothing could edit a contractor. Behind that sat a second fault: the year's total was saved when a payment was recorded, so it would have carried last year's figure past January 1.

**What changed.**
- Each contractor has Record payment (amount, date, how it was paid, optional rehab project, note), Payments (the list, with Take back) and Edit (legal name, address, tax ID).
- The year's total is added up from the payments when the page is read, by date paid, for the calendar year where the organization is. The saved totals are no longer written or read.
- Card and payment-app payments are listed but left out of the 1099-NEC total, and the form says why. The badge and the count on the 1099-NEC button read only the money that counts.
- Pressing Record twice, or retrying after a lost connection, saves one payment. A zero, negative or future payment is refused in plain words.
- Taking a payment back deletes it, as a property expense does. What it said stays in the audit log, written in the same transaction.
- A payment linked to a rehab does not change that rehab's costs. They are two records, and the form says to enter the cost on the rehab too.
- A view-only teammate can read the payments and is not shown the buttons. The server already refused their writes.
- The page and the flipper's Today card now read the threshold from its one source (`NEC_THRESHOLD_CENTS`). The figure is unchanged at $600, and the page still says it is unconfirmed.

**Proof.** 22 new tests pass: 12 drive the real routes against a real database, 10 render the real page. 152 tests in 15 neighbouring files pass. 21 deliberate breaks were each caught. Every lint and ratchet step of `npm run check` passes and the commit hook type-checked it. CI runs the rest.

**Left open.**
- The threshold itself. The repo holds $600 until a tax reviewer confirms the 2026 figure (founder decision 2026-11-05). Federal law raised it to $2,000 for payments made after 2025. Until it is confirmed the flag errs toward too many reminders, and the forms stay withheld.
- "W-9 on file" in the badge means a tax ID is on file. The W-9 document itself has a table and no upload.
- The Today card's label, "1099-NEC eligible", says more than a count over an unconfirmed threshold can.
