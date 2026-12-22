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

**Proof (routes).** `tests/unit/acquisitionRadarRoutesAnswerByClass.test.ts` passes 23/23; against main's route file, 21 of them fail. Seven mutations of the fix (each 404 check, both leak paths, the id rule, the status check, the notes check) each turn at least one test red. colon-any 1221 → 1218, measured.

**Radar calibration follows the founder's "pursued" ruling (7898294114).** `calibrateRadarWeights` counted an opportunity as pursued when its status text was pursued / under_contract / closed / due_diligence. Nothing in the product writes that vocabulary, and the status route accepts any text, so a label was the only "pursuit" it could see. Two more defects sat in the same method:
- It wrote its result into the module-level `DEFAULT_WEIGHTS`, so one org's outcomes re-weighted the radar for every org (the desk classed this as cross-org leakage, 7899197703).
- It returned nothing and swallowed its own faults, so `POST /api/calibration/radar` answered "Radar weights calibrated." after returning early for lack of outcomes, and after failing.

Now:
- **Pursued** = a deal is recorded in the same org on the opportunity's property. Status text is never read for this.
- Calibrated weights are kept per org (`calibratedWeightsFor(org)`). `DEFAULT_WEIGHTS` is frozen.
- The method returns `{ calibrated, reason?, totalOpportunities, totalPursued, weights? }` and lets faults propagate. The route answers through `describeRadarCalibration`: "not enough pursued opportunities yet" is said as that, and a fault is a 500.
- Calibrated weights live in process memory, as before. A restart returns every org to the defaults.

Proof: `tests/unit/radarCalibrationCountsRecordedPursuit.realdb.test.ts` passes 3/3 on Postgres. Five mutations each turn it red:
- pursuit read from the status labels;
- the org predicate dropped from the deals read;
- the result written back into the shared defaults;
- per-org storage collapsed to one key;
- the route answer claiming "calibrated" on a refusal.

**Gates.** I ran the full `npm run check` on this tree: check_rc=0. The first run went red at `lint:reachability` (internal-only-exports 1194 > 1193), because `calibrateWeightsFromOutcomes` was exported with no caller outside its module. I fixed the occurrence by dropping the `export`; the baseline is unchanged. as-any is 887 → 885, measured.

**Left open, on purpose.**
- The status route still checks `status` only for being non-empty text. With calibration no longer reading it, the status is a label for the operator, not an input to scoring.
- No client calls `/api/radar` today. The router is mounted (`server/routes.ts`) and reachable, but no screen depends on it.
- The widened error census (#1561, landed in #1604) now reads `sendError`, and listed this route file 3 times. Its line is removed here, measured by the census test.
