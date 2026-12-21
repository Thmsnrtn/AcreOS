## 2026-12-21 — acquisition-radar routes answer by class (cloud lane)

**What changed.** Three Land routes under `/api/radar` (`server/routes-acquisition-radar.ts`) sent every caught error back as `sendError(res, 400, "BAD_REQUEST", error.message)`. The radar service refuses nothing on purpose, so each of those was a fault, sent in the driver's words and labelled the caller's mistake. Two of the routes also reported success for writes that touched no row:
- PUT `/config/:id` answered 200 with no config when no config of the org had that id.
- PATCH `/opportunities/:id/status` answered `{ success: true }` when no opportunity of the org had that id.

Both ids went through `parseInt`, so `"abc"` reached the query as NaN and `"12abc"` silently became 12.

Now:
- A malformed id is a 400 with fixed copy, and no query runs.
- A missing row is a 404.
- A missing or non-text status, or review notes that are not text, is a 400.
- Every fault is `Errors.internal` (a 500 with fixed copy).

**Proof.** `tests/unit/acquisitionRadarRoutesAnswerByClass.test.ts` passes 23/23; against main's route file, 21 of them fail. Seven mutations of the fix (each 404 check, both leak paths, the id rule, the status check, the notes check) each turn at least one test red. colon-any 1221 → 1218, measured.

**Left open, on purpose.**
- `status` is checked only for being non-empty text, not against a vocabulary. The repo has two that disagree: the schema comment on `opportunity_scores.status` (new, reviewed, contacted, in_progress, acquired, passed, expired) and `calibrateRadarWeights`'s "pursued" set (pursued, under_contract, closed, due_diligence). Choosing one is a product call. Until it is made, a status written through this route may never count as "pursued" in calibration.
- No client calls `/api/radar` today. The router is mounted (`server/routes.ts`) and reachable, but no screen depends on it.
- These were `sendError` sites, which the caughtErrorText census does not read (desk post 7897318257). The census baseline does not move.
