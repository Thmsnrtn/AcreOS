## 2027-01-01 — Sample data is dated by the customer's own day

**What was wrong.** Sample records were dated from the server's date, which in the US evening is already tomorrow. A customer who added sample data on the last evening of a month got their newest sample rent and expenses in a month their own reports had not reached. The 12-month report was then short by a month of taxes and insurance. Sample stays, rehabs and permits were a day late every evening.

**What changed.**

- Every sample rent charge, payment, expense, lease, shared-cost period, stay, rehab and permit is dated from the account's own day, in the time zone set in Settings → Organization.
- One date rule replaces the four the seeder had.

**Proof.** `sampleDataDays.realdb.test.ts` sets the clock to the last evening of a month in New York and of a year in Honolulu, adds the sample data on a real database, and reads the real 12-month report. Ten deliberate breaks each fail a test. The tests around it: 1512 passed. Every lint and ratchet step of `npm run check` passes and the commit hook type-checked it. CI runs the rest.

**Left open.**

- Sample notes and tax certificates are still dated from the moment they are added, so one can be a day off in the evening. No total depends on it.
- Sample data added before this keeps its dates. Clearing it and adding it again fixes them.
