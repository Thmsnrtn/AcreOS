## 2026-12-19 — Morning briefing: no tile prints a constant zero as a measurement

**What shipped (draft PR, cloud lane):** the copy decision left open in `2026-12-18-overnight-matches-today.md`, taken as the no-fabrication rule reads (refuse, not fabricate).
- The overnight block of the morning briefing email (`generateEnhancedBriefingEmail`, `server/jobs/autonomousDealMachine.ts`) always printed four tiles. Two of them could only ever be 0:
  - "Leads Added" — the machine creates no leads, and `leadsAutoEnrolled` is hard-coded 0 per org.
  - "Follow-Ups Queued" — `runAutoFollowUpEngine` is quarantined under every offered stance.
- Both now render only when they count something that happened. "Hot Deals Found" and "Matched" are measured every run, so they always render, a zero included. The grid takes as many columns as there are tiles.
- No field, job output or reader changed: a future engine that really adds leads or queues follow-ups shows up with no further edit.

**Proof:**
- Two new cases in `tests/unit/overnightMatchesReachToday.test.ts`:
  - a quiet night prints neither tile, with a measured zero still shown;
  - each tile prints with its count when it is non-zero.
- Red on main (2 failed).
- Mutations, all red: each tile made unconditional, the follow-up tile suppressed, the grid fixed at four columns.
- The neighbouring deal-machine fence and run tests pass: 51/51.

**Left as found:**
- The briefing reads the latest machine row of any status, while the Today panel reads the latest completed row (noted 2026-12-18).
- The "hot deal(s) overnight" subject counts matches.
