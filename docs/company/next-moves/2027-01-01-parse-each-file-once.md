## 2027-01-01 — The repo-wide checks parse each file once

**What was wrong.** About 90 tests and 16 lint scripts read the whole repository, and each one parsed every file again to drop its comments. That made every run slow, here and in CI. On a busy coverage run one of them passed its two-minute limit and turned a pull request red that had nothing wrong with it.

**What changed.**
- Where a file's comments are is now kept on disk, in `node_modules/.cache/comment-answers`, and both comment strippers look there first (`scripts/lib/comment-answers.mjs`).
- The name of a saved answer is a hash of the file's text, the code that finds the comments and the TypeScript version. A change to any of them is parsed afresh.
- A saved answer that is damaged, out of order or doesn't start on a comment is ignored and the file is parsed. A disk that can't be written costs time, nothing else.
- No check was loosened, skipped or given a longer limit.

**Proof.** The old and new strippers gave the same text for every one of 8,955 files, when parsing and when reading the saved answers. That comparison found one file where my first version differed, and that shape now has its own test. `certificationSurfaceIsDeleted.test.ts` went from 27 to 5 seconds and the reachability lint from 42 to 11. 13 deliberate breaks were each caught by a test. The tests around it: 983 passed. Every lint and ratchet step of `npm run check` passes and the commit hook type-checked it. CI runs the rest.

**Left open.**
- CI starts with an empty folder on each run, so there each file is still parsed once per run. Keeping the folder between CI runs would save that too.
- The folder isn't pruned. It holds about 30 MB for the whole repository and goes away with `node_modules`.
