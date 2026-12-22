## 2026-12-21 — A radar opportunity's status comes from one list

**Before.** `PATCH /api/radar/opportunities/:id/status` saved any text. The alert job looks for `new`, so an opportunity saved as "New" or "to call" dropped out of alerts and out of every status filter. Filtering on a status that doesn't exist answered with an empty list, which reads as "no opportunities".

**What changed.** The seven statuses the column already documented are now a list, `RADAR_OPPORTUNITY_STATUSES` in `shared/schema/acquisition-intel.ts`: new, reviewed, contacted, in_progress, acquired, passed, expired. Saving or filtering on anything else is a 400 that names them. No migration.

**Tests.** `acquisitionRadarRoutesAnswerByClass.test.ts` has nine new cases. Accepting any text on save, accepting any text in the filter, and ignoring capitals each turned a test red.

`npm run check`: every lint and ratchet step rc 0 on this tree, and the commit hook type-checked it. The full run, `check:tests` included, is CI's

**Left open.** Nothing in the app calls the save route yet. A status saved earlier outside the list stays as it is.
