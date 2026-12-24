## 2026-12-21 — Two tests no longer fail by chance

**What was wrong.** Nothing a customer sees. Two tests could fail a run with
nothing broken, and on 2026-12-24 they failed three.

- `linksOpenTheRecord` opens the whole app in its last test and ended while the
  app was still loading its other pages. A page arriving late made React warn
  into a closed test worker, and vitest fails a run for that even when every
  test passed.
- `fullExportHoldsEveryRecordTable` checks that a customer's export leaves out
  tenants' private numbers by searching the file for short ones such as "4321".
  A record's random id held "4321". Simulated, that is about one run in 150.

**What changed.** The first test waits for those pages before it ends. The
second searches every cell except the four that are random in the test (the id,
the made-up last name and the two timestamps), and counts the cells so that
none drops out unseen. No product code changes, and nothing is skipped.

**Proof.**
- Late pages, before: warnings after the last test in two of three runs.
  After: none in twelve, nine of them three at a time to slow the machine.
- Export: four private values leaked on purpose into allowed columns, one at a
  time (ID digits, credit score, date of birth, income). The test caught all four.
- `npm run check`: rc 0 for the first test's change; the second changes one test
  file, which passes with the type check and the commit hook.

**Left open.** Nothing.
