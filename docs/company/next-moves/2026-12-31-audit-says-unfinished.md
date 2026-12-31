## 2026-12-31 — The scheduled browser audits say when they didn't finish

**What was wrong.** The last three Desktop-feel Audit runs failed with "0 red, 6 amber", so it looked as if skipped checks had failed them. They hadn't. Each run hit its own 30-minute limit: 272, 326 and 334 checks passed before time ran out, where all 350 had passed in 21 minutes on 2026-12-29. Playwright files a check it never reached under "skipped", and the audit counted it with the ones that skip on purpose. The issue it opened gave no reason at all.

**What changed.**
- Both audits (Desktop-feel and Customer Journey) count the checks they never reached on their own, and call that part of the run "unfinished" instead of "amber".
- The log, the summary, the issue and its follow-up comments give the reason, such as "The run stopped before it finished: 19 of 392 checks never ran".
- What passes and what fails is the same as before: skipping on purpose never fails a run, not finishing does.

**Proof.** The shapes in the tests were read off a real Playwright 1.65 run cut short by its time limit, and one with a failed check that others depended on. Eight deliberate breaks, all caught. The tests around it: 912 passed. Every lint and ratchet step of `npm run check` passes and the commit hook type-checked it. CI runs the rest.

**Left open.**
- Why the runs take longer: staging has answered more slowly since 2026-12-30. The time limit stays at 30 minutes, because a slow staging is worth knowing about.
- The new wording in the workflow is checked by reading the file. The first scheduled run that fails after this lands will show it for real.
