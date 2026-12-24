## 2026-12-21 — A test no longer ends before the app has finished loading

**What was wrong.** Nothing a customer sees. `linksOpenTheRecord` opens the whole
app in its last test and ended while the app was still loading its other pages.
A page arriving late made React warn into a closed test worker, and vitest fails
a run for that even when every test passed. It failed two unrelated pull
requests on 2026-12-24, one of them at the end of a 90-minute coverage run.

**What changed.** The test waits for those pages before it ends. No product code
changes, and nothing is skipped or loosened.

**Proof.**
- Before: warnings after the last test in two of three runs.
- After: none in twelve runs, nine of them three at a time to slow the machine.
- `npm run check`: rc 0

**Left open.** Nothing.
