## 2026-12-18 — Every scheduled job's output has a reader: register + gate (self-operation program)

- **Why.** For eleven days the nightly autonomous deal machine recorded per-org tax-sale matches (`perOrgFeedstock` in its `background_jobs.result`) and nothing read them. Every gate stayed green, because every gate asked "did the job RUN?" and none asked "did its OUTPUT reach anyone?".
- **What landed** (uncommitted in the wave worktree; the lead ships it):
  - `server/jobs/jobOutputReaders.ts` is a test-only register with one export, `JOB_OUTPUT_REGISTER`. It maps every job in `JOB_ROSTER` (177) to one of three places:
    - a verified reader: 166 entries across 6 output shapes;
    - `JOB_OUTPUT_DEBT`: 13 outputs that reach nobody;
    - `JOB_NO_OUTPUT`: 6 purge or infra jobs.
  - The register also lists the run-result keys that `background_jobs.result` blobs carry: 2 read, 14 debt.
  - `tests/unit/jobOutputsHaveReaders.test.ts` takes its population from `JOB_ROSTER`, its registration spans from `withJobLock` and `scheduleSelfRescheduling`, and its result keys from every `.update(backgroundJobs).set({ result })`. None of these is a hand list. It then checks each claim against code, not against the register:
    - the writer writes the output;
    - the reader reads it and is itself imported by production code;
    - the job's own entry reaches the writer;
    - a shared sink (alert spine, pager, dispatch queue) needs the job's producer to actually call it;
    - in a file that registers many jobs, the write must sit in that job's own span;
    - a table that many files write needs a column, or a reader that takes whole rows;
    - a debt entry that gains a reader fails until it moves over and the baseline drops;
    - a no-output job must be destructive and must record nothing.
  - Ratchets: `debtBaseline` is 13 and `runResultDebtBaseline` is 14. Both may only shrink.
  - Reachability allowlist: one `export` entry, the same "test-only registry" shape as `statuteRegister.ts`. All 11 counts are unchanged.
- **Falsified.** 14 mutations of governed code or the register were applied, and every final one went red:
  - dropping the `perOrgFeedstock` debt;
  - a feedstock reader appearing;
  - breaking the morning-brief `perOrg` read, including with the read left only in a comment;
  - a new unread result key;
  - a fake roster job plus a lock site;
  - pointing a reader at an unrelated file;
  - the reader route no longer reading;
  - a purge job that starts inserting, or stops deleting;
  - a producer that stops calling `raiseAlert`;
  - a multi-job file whose write moves out of the job's span;
  - a debt table that gains a live reader.

  One mutation first stayed green: a producer that destructured `raiseAlert` from `await import()` but never called it. The fix strips import bindings before the "uses symbol" test. That surfaced, and fixed, a real injected-dependency shape in `continuousLoop.ts` (`enqueue: enqueueDispatch`).
- **The build queue** (debt ranked by value lost):
  1. `pre_churn_ladder_sweep`: `pre_churn_rungs` are never read and the rung's intervention is never sent.
  2. `perOrgFeedstock`: tax-sale matches. CURED by #1469 (now in `RUN_RESULT_READERS`, debt 14→13).
  3. `feature_engineering` writes `aiInsights`, a column `properties` does not have, through an untyped cast. Drizzle's `buildUpdateSet` drops the key, so the SET is empty. The write cannot land (read, not run).
  4. `property_vision_reimaging`: the visual snapshots.
  5. `customer_concentration`: the snapshots.
  6. `reconciliation_cron`: the run records.
  7. `model_upgrade_backfill`: the recommendations.
  8. `embedding_refresh`: the refreshed vectors. Their only reader, `vectorSearch.ts`, has no importer.
  9. `api_telemetry_rollup`: the monthly rollups.
  10. `backup_restore_verify`: the PASS marker.
  11. `vm_resource_tracker`: the samples.
  12. `autonomous_deal_machine`: `campaign_leads`.
  13. `periodic_statement_skips`.
  14. `api_queue` polls an empty queue every 10s. Nothing enqueues any more.
- **Found, not fixed:**
  - `/api/admin/alerts` (the founder alert list) has no client caller. A directly-written `system_alerts` row reaches the founder only as a count. Alerts raised through `raiseAlert` do reach the founder's command view as domain-audit findings.
  - The Solene retro and review jobs write markdown onto the worker's disk. Only the self-audit staleness detector reads those files.
- **Next.** Lift debt in rank order, starting with the pre-churn ladder. When a founder surface lists job-output debt, it must consume `JOB_OUTPUT_REGISTER` rather than restate it, and the reachability allowlist entry then goes stale.
- **Audit follow-up (same PR).**
  - **Desk N1:** the run-result sub-gate now requires a claimed reader to be live, imported by another production file, the same rule the job-output gate applies. Only live files count as "curing" a debt entry, and a floor keeps the reader register from being empty. Falsified with an orphan module reading the result keys:
    - orphan as reader: green before, RED after;
    - orphan reading a debt key: RED before (a false cure), green after.
  - **CodeQL 9933/9934:** the unused `d` loop variable became an `if (debts.length > 0)` guard. Behaviour is unchanged.
- **Composed with #1469 (main 59492d147).** Merging main left this gate GREEN with `perOrgFeedstock` still filed as debt, although #1469 had cured it. The route selects the run rows; `overnightMatchesForOrg` in a service module reads the key. The same-file predicate saw neither half, so "a debt entry that gains a reader goes red" was false for a parser-delegated read.
  - **Fix.** A reader entry may name `readVia: { file, symbol }`. The gate accepts it only when the reader selects `background_jobs` rows of the type, calls the named imported function with a `…result` argument, and that module defines the function and reads the key. The debt-cure check counts the same hand-off.
  - **Second blind spot, same day.** A first cut that counted any imported module mentioning the key called three false cures (`hotDealsFound`, `leadsAutoEnrolled`, `followUpsScheduled`): the scheduler `overnightJobs.ts` reads run rows for its due-check and imports the deal machine, which is the job's WRITER. The required `…result` hand-off rules that out.
  - **Falsified:** renaming the key read in `overnightMatches.ts` → RED; passing `undefined` in place of `run?.result` → RED; unwiring the route's import in `routes.ts` → RED. That last needed the liveness check added to the `readVia` path, which had skipped it.
- **CI on `360ebf6dc` found two neighbour gates reading the register as code.** The register names files and tables as DATA, in string literals:
  - `financialLedgerReadersAreBookScoped` derived its population with a bare `financialLedger` substring scan. It counted the register's `"financialLedger.amountCents"` as a ledger reader. The predicate now blanks single- and double-quoted strings, one line at a time, before matching; template literals are kept because `${financialLedger.x}` is a real reference. Falsified: a real reader with a quoted string on the same line → RED; a reference inside a template literal → RED; the blanking turned into a no-op → RED (the register returns). No file on main left the population (derived still equals the 21 enumerated).
  - `forecastingStaysFounderOnly` deliberately counts string literals, because a fetch path really does reach forecasting. The register is allowlisted there with its reason: it names forecasting files as data, imports nothing from forecasting, and has no production importer.
