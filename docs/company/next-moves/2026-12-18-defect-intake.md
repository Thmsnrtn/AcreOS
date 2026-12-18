## 2026-12-18 — Production failures become defect intake on the Decisions door (self-operating S5)

- **Why.** When something broke in production, the evidence was already in the database, but nothing turned it into work. A job that kept throwing left `job_health_logs` and `job_runs` rows. A route that kept answering 5xx was counted in `api_telemetry_samples`. With no employees, nobody read them.
- **What.** A new hourly job, `defect_intake`, files ONE card per recurring failure in the existing decisions inbox. There is no new table, route or nav entry, and it sends nothing.
  - **The rules.** `shared/decisions/defectIntake.ts` holds them, as a pure function:
    - Fingerprint = kind + subject (job name, or route key).
    - A job is filed at 3 failures in 72h. A route is filed at 5 server errors spread over at least 2 telemetry windows.
    - An open card is refreshed with the new count and last-seen time, never duplicated.
    - An answered card is never reopened. Only failures recorded after the answer count, and the new card links back to the old one.
    - Error text is redacted (`redactPII` + `redactCredentials`) and cut to 300 characters.
    - The card says "Observed, not diagnosed" and carries no action payload and no option action, so nothing can apply or execute it.
  - **Reading and filing.** `server/jobs/defectIntakeJob.ts` reads the three tables. It counts only roster jobs, so probes, shadow rows and operator markers are skipped. One failure that left rows in both job tables counts once.
  - **Flood control.** New cards go through the existing inbox throttle (`raiseIfAllowed`, at most 3 new cards a day), worst failures first, so an outage that fails every job cannot flood the inbox. Each card then goes through `createDirectDecisionCard` (interrupt arbiter, Class B).
  - **The executor.** The opt-in autonomous executor now never triages or closes a `defect_intake` card: it is left out of the executor's pending query and hard-stopped in `processInboxItem`. The card has its own "If you do nothing" sentence.
  - **Registration.** The deadman's registration block moved verbatim into `server/jobs/productionSignalJobs.ts`, beside the new job, to pay for the job under the monolith's line ratchet (4673 → 4644, measured). The population snapshot diff is exactly the new registration.
- **Gates.**
  - `defectIntakeClassifier`: 21 tests.
  - `defectIntakeJob`: 11 tests. They cover two-run dedupe, the answered-then-recurs link, the throttle, worst-first order, redaction end to end, reader SQL and inbox-write predicates rendered through the pg dialect.
  - `defectIntakeNeverAutoResolved`: 2 tests.
  - `defectIntakeSignalPopulation`: 4 tests. Every failure-shaped table under `shared/` (27, derived from the schema) must be read by the job (parsed from its `.from()` calls) or excluded with a reason. On its first run it found `solene_failure_modes`, which I had not listed.
  - 29 mutations, all red. One went green at first (a future-dated failure was allowed to count); that test was strengthened, and the mutation is now red.
- **Read here: 3 sources. Excluded with reasons: 25** (27 failure-shaped tables = 25 excluded + the 2 job tables; the route telemetry table is read but not failure-shaped by name). Among the exclusions, `system_alerts` is derived from the same job failures, and `incidents` / `provider_health` already reach the founder. `circuit_breaker_state` is one overwritten row per provider, so recurrence cannot be counted from it. `outbox_dlq` holds job copies plus event dead-letters, and `error_boundary_trips` carries customer ids.
- **Next moves.**
  1. Circuit-breaker recurrence: it needs a trip history (a row per trip), which this slice did not add.
  2. Event dead-letters (`outbox_dlq` non-job rows) and `ledger_dead_letters` as intake sources.
  3. Client crash intake from `error_boundary_trips` with ids stripped.
  4. Measure: count of `defect_intake` cards filed per week, and median time from first failure to card. Neither is measured yet; the job logs filed, refreshed and throttled counts per run.

**Coordinator verification.** I re-ran the builder's tests: 72/72. I also ran my own mutations:
- removing the executor's early return (by changing the comparison) → RED;
- recommended-action text claiming an automatic fix → **green at first**. The honesty check read only `sophieAnalysis` and `recommendedAction`, and only a short phrase list. It now reads every founder-visible text field (subject, analysis, recommended action, its label, every option label) against a wider claim pattern, with a floor of at least 5 fields. That mutation and an option label saying "restarted it" are now both RED.

**Composition.** If S1 (#1474, every job's output has a reader) lands first, `defect_intake` must be entered in `JOB_OUTPUT_REGISTER`: its reader is the founder Decisions inbox. If S3 (decision defaults) lands first, its `decision_default_apply` job and this job both change the `runScheduledJobs.ts` line count and the monolith snapshot; whichever lands second re-measures both.
