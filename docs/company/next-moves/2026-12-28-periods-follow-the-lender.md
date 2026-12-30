## 2026-12-28 — A payment counts in the lender's own month and year

**What was wrong.** Reports cut their months and years at UTC midnight, which is
six in the evening in Chicago. A card or automatic payment made on the evening of
December 31 was in that year on the borrower's Form 1098 and in the next year in
the lender's own annual interest report and portfolio P&L. The Finance months, the
collections chart, the cash-flow waterfall, the dashboard sparkline and Pax's
"this year" did the same at every month end. A borrower's statement "through
December 31" left December 31 out entirely.

**What changed.**
- `shared/dates/periods.ts` is the one rule: where a day, month and year begin in a
  time zone, and which day a stored value names. A date somebody picked (stored at
  UTC midnight) is that day everywhere; any other value is a moment.
- The annual interest report, the 1099-INT totals built on it, the portfolio P&L,
  the Finance page's months and month-to-date figures, the collections chart, the
  waterfall, the dashboard sparkline and Pax's finance answer all use it. The P&L
  opens on the year it still is where the lender is.
- Assignment fees and flips sold this month count a closing on the 1st as this
  month's, in every time zone.
- Payments on bought notes are stored as plain dates and are now compared as dates,
  in the lender's current month.
- A borrower's statement includes its last day, prints the day each payment was
  made where the lender is, and refuses a date that does not exist.
- `resolveOrgTimeZone` moved to `server/utils/orgTimeZone.ts`, because
  `bookkeeping.ts` and `form1098Batch.ts` would otherwise import each other.

**Proof.** `periodsFollowTheLendersCalendar.realdb.test.ts` asks every one of these
reports, through its real route, about the same two payments for a lender in Chicago
and one in UTC, and checks the interest report against the 1098's own ledger. A
second half walks every day of a year in six time zones, clock changes included.
All 21 deliberate breaks were caught. 2,239 tests in the 142 files near the change pass.

Every lint and ratchet step of `npm run check` passes and the commit hook
type-checked it. CI runs the rest.

**Left open.**
- Periodic statements still run on UTC month cycles. Moving the boundary could drop
  a payment between two cycles that were cut differently, so it needs its own change.
- Commission year totals, the landlord's month-to-date rent, the cash-flow forecasts
  and investor analytics still start their months in UTC.
- `getCollectionRate` leaves out the last day of each month. Nothing calls it.
