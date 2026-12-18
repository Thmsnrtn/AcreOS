## 2026-12-18 — The Letter says whether the product worked last night (S4 reaches the founder)

**What changed.** `readNightlySelfTest()` (S4, #1472) landed with one production
caller: the nightly workflow's own report job. The founder could only learn whether
the five verticals worked overnight by opening GitHub. Now:

- `nightlySelfTestLines()` in `shared/evidence/nightlySelfTest.ts` is the ONE projection
  of a reading into sentences (failures first; stale and not-measured never read as a
  pass). The reading types moved beside it; the server module re-exports them.
- `GET /api/founder/letter/self-test` (founder-only, in the Letter's route module) serves
  `readNightlySelfTest()`.
- The Letter (`/founder`) mounts `LetterSelfTest` under "this week"; the 7am briefing
  email adds the same paragraph and gives it to the narrative model as a fact.
- `letterNightlySelfTest.test.ts` pins projection, adoption, the endpoint population and
  the email's verbatim sentences; 8 mutations red. `founderWeekAdoption.test.ts` now mocks
  the reader so it never reaches GitHub from a unit test.

**Not done.** The away posture (`awayStatus()` / `heldForFounder()`, S3 #1475) still
needs the same treatment once #1475 lands. The founder bundle grows by this section;
measured on a founder build before the PR (see the PR body).
