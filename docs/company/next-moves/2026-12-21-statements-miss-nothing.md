## 2026-12-21 — Receipts and statements leave nothing out

### What was wrong

- A tenant who was paid up got a receipt ending "Next payment due ." The last
  payment on a loan did the same ("Next payment of $ is due on ."), and rent held
  for a later month was "your rent of $1400 for ."
- The receipt's year-to-date figure had no end date. December rent typed in after
  January's counted January as last year's.
- A December loan payment typed in after December's statement was issued appeared
  on no statement at all.
- The monthly statement run happened only if an hourly check landed in one hour on
  the 1st. A deploy across that hour skipped every borrower for the month.
- The account statement a borrower downloads listed 20 payments and totalled all
  of them.

### What changed

- The next rent date comes from the ledger, then from the lease, using the same
  planner that posts the charges and allowing for rent already paid ahead. With no
  single honest date (an earlier month is owed, the lease is ending, the next
  period is a part-month) the sentence is left out. This happens at send time, so
  workflows customers installed earlier are fixed too.
- Year to date covers the payment's own calendar year.
- The next statement lists payments recorded since the last one, with their real
  dates, for both loan books. Its totals equal its list. The PDF says when earlier
  payments are included, and that a payment from last year counts in last year's
  totals. Statements already issued are not touched.
- The statement run catches up from the 1st at 09:00 UTC through the 28th, once a
  month. A run with errors is tried again the next day. A repeat cannot write a
  second statement, and each statement's email carries one key, so it cannot be
  sent twice. A loan added after the 1st does not get last month's statement. The
  job moved to `server/jobs/periodicStatementsJob.ts`.
- Every payment is on the downloadable statement.

### Proof

- 5 new tests of the receipt wording (`receiptText`).
- 18 new tests on a real database: `rentReceiptFacts` (8),
  `statementShowsLatePayments` (3), `periodicStatementsCatchUp` (7). One new email
  test. The test that pinned the 20-row cut now expects every row.
- 13 mutations, each putting one old behaviour back. All 13 went red.
- 35 files of these and neighbouring tests: 409 passed.
- `runScheduledJobsIdempotent` failed at random on a busy machine: it took 0.3 quiet
  seconds to mean every job had registered. It now waits for the imports it is
  waiting on.
- Ratchets lowered: scheduler line count 4578 to 4503; one unscoped payment query
  removed from the tenancy register.
- `npm run check`: every lint and ratchet step rc 0 on this tree, and the commit hook type-checked it. The full run, `check:tests` included, is CI's

### Left open

- A statement prints the live balance. When the monthly run catches up late, that
  can include a payment made after the month it covers. The statement now says
  "Balances as of" with the date; the balance itself is unchanged.
- Payments missed before this ships, where a later statement has already gone out,
  are not recovered. That would mean reissuing statements.
- If a server stops between handing an email to the mail provider and recording it,
  the email is not sent again and the statement is marked failed. It is still in
  the borrower portal.
- A loan paid off between the 1st and a late catch-up run gets no statement for the
  month before.
- Re-issuing an old statement by hand, after a later one already listed a late
  payment, would list that payment on both.
- Receipt amounts still print like "$1400.5".
