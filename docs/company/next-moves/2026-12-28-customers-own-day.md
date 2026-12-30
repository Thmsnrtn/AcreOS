## 2026-12-28 — A customer's day is their own, not UTC's (money, letters, deadlines, lateness)

**What was wrong.** The server worked out "today" as the UTC day. From five in
the afternoon Pacific, or seven in the evening Eastern in winter, that is
already tomorrow. So a payoff quoted in the evening charged a day of interest
that had not accrued, letters and notices carried tomorrow's date, and rent, a
redemption deadline and a deposit at risk all turned a day early. On the
evening of December 31 it was already next year. The right rule existed
(`orgToday`) and a few places used it.

**What changed.**
- `server/utils/orgToday.ts` now also has `orgTodayIso` for the written date,
  a form for code inside a transaction, and `zoneToday` / `zoneTodayIso` for a
  request that already holds the organization's row.
- Every customer-facing place reads it: payoff quotes and letters, lien
  releases, tax notices, borrower letters and their "days past due", note
  servicing and import, origination, rent (late fees, aging, expiring leases,
  recertifications, card payments), redemption clocks and tax deadlines, earnest
  money, rehab, subdivision, permits, wholesale, books and Pax's tools. Pure
  functions are handed the day by their caller.
- The nightly redemption job says a window has lapsed only once the holder's own
  day is past the deadline. It runs at 03:15 UTC, which is still the evening of
  the deadline in the US, and it said "file foreclosure" while the owner could
  still redeem.
- The first payoff of a note created on the Finance page charged one day too
  many in every US time zone, at any hour: the start date was read as the
  evening before. It is now the day that was picked.
- The Section 8 recertifications list answered every request with an error,
  because its date sum is one Postgres does not accept. It works now.
- `tests/unit/customerDaysAreTheCustomersOwn.test.ts` reads the whole server and
  fails on any new place that takes UTC's day. It found 187 before and
  79 now; those 79, in 54 files, are listed with the reason: RangeMeridian's own figures, limiter and billing keys, file
  names, nightly jobs and sample records.

**Proof.** 303 test files that name a changed file, 4,557 tests, all pass, on a
real database where the route needs one. The new behaviour tests hold the clock
at 02:00 UTC and run the same facts for a lender in Los Angeles and one on UTC.
23 deliberate breaks in the new code each fail a test. Every lint and ratchet
step of `npm run check` passes and the commit hook type-checked it. CI runs the
rest.

**Left open.**
- A payment's own date is still read as an instant (`payments.payment_date`, and
  the 1098 batch), which existing tests pin. A payment entered as January 1 can
  read as December 31 for a US lender. That needs its own change.
- An operator's own time zone can differ from the organization's. The
  organization's is used everywhere.
- The 1031 exchange countdown (`computeExchange1031Status`) counts from the
  instant and truncates, so it is up to a day early. It was left alone.
