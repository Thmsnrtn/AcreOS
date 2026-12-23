## 2026-12-21 — A test that failed every night between midnight UTC and midnight in New York

`tests/unit/todayKnowsANoteOrLeaseBook.realdb.test.ts` buys a note that is 40
days late, counted in UTC, and expects Today to say "is 40 days past due".
Today counts where the customer is, and a new organization is in New York by
default. From midnight UTC until midnight there it says 39, which is right for
that customer, and the test failed: every pull request whose checks ran in
those hours went red.

The product is not changed. The test's customers are now kept in UTC, the same
calendar the test counts in. The case that checks a customer in Chicago around
midnight sets its own time zone and is unchanged.

- Seen failing at 00:10 UTC on a branch with none of these pages changed, and
  in CI on another. Passing at 00:15 UTC with the fix, 9 of 9.
- The other 25 real-database tests that build a UTC day from the current time
  were run in the same hour, 259 passed. None of them has this fault.
- `npm run check`: every lint and ratchet step rc 0 on this tree, and the commit hook type-checked it. The full run, `check:tests` included, is CI's

Checks that went red only on this test pass on a re-run after midnight in New
York, or with this merged in.
