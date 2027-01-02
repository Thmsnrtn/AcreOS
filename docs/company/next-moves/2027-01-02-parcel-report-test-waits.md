## 2027-01-02 — The parcel report outage test waits for saved answers

**What was wrong.** `parcelReportDuringAnOutage.realdb.test.ts` failed on `main` at `b879b1deb`. The lookup registry saves a source's answer without waiting for the write, on purpose, so a report isn't held up. The test read the saved answer straight after the report, or after a fixed 100 ms, and on a busy machine the read came first.

**What changed.**
- The test now follows each save the registry starts and waits for them all before it reads or clears the saved answers.
- The two fixed 100 ms waits are gone. No app code changed.

**Proof.** With the save slowed by 400 ms, the old test failed on the same line as on `main`, and the new one passed all 10. At normal speed it also passes all 10. Every lint and ratchet step of `npm run check` passes and the commit hook type-checked it. CI runs the rest.

**Left open.**
- None.
