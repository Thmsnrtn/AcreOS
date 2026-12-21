## 2026-12-19 — Support remedy honesty: ten "fix it" tools now say only what they did

**What changed.** A read-only inventory named ten support and agent remedies that reported effects they never had. All ten were checked against the code before fixing, and all ten were real. Each one now either does the real thing or says plainly that nothing was done:

1. **`apply_bulk_fix`** (`paxLearning.applyBulkFix`).
   - `clear_cache` still clears Pax's cached account summary.
   - `retry_failed_jobs` now re-queues the org's failed jobs through `jobQueueService.retryFailedJobs`. It used to call `processJobs()`, which does nothing under BullMQ. It counts as fixed only when at least one job was queued.
   - `resync_data` (only a platform health check), `refresh_sessions`, `reset_limits` (log lines only) and unknown actions now report "not applied", never "fixed".
   - The `notifications` echo is gone; nothing ever notified anyone.
   - `resync_data` was removed from the tool's enum.
2. **`fix_data_integrity_issue`** no longer runs `UPDATE deals SET property_id = NULL`. That column is NOT NULL with a RESTRICT FK, so the UPDATE matched nothing (and reported `fixed: true`) or would have thrown.
   - It now counts this org's deals that are not linked to one of its own properties and changes nothing.
   - The result is one of three: "nothing to fix", "found N, none changed" (handed to a person), or a refusal for issue types it does not check.
   - `detectDataIntegrityIssues` uses the same count and no longer calls the issue auto-fixable.
3. **`unlock_stuck_jobs`** reports this account's stuck jobs and restarts none.
   - It used to flip the in-memory copies to "pending" for every org (no org filter) and say "They will be retried automatically".
   - No queue API can restart a running job without risking a double run, so the stuck jobs go to a person.
4. **`schedule_proactive_outreach`** says "posted in the app". The email branch was a comment.
   - Email-only requests are refused and write nothing.
   - Email was removed from the enum.
5. **`send_proactive_warning`** says "posted in the app as an alert … not emailed or texted" instead of "sent to user".
6. **`apply_billing_fix` / `send_update_payment_link`** says the link was created and not sent (`sent: false`). The ask card now reads "Create a link to update your payment method" (`paxAskSummary`), not "send update payment link".
7. **`PAX_SYSTEM_PROMPT`** no longer advertises "Clear cached data" (the tool was deleted 2026-08-20). The "clear caches" workflow step and the cache-clearing memory example were also removed, and the capability list was renumbered.
8. **`sentinel_devops:restart_failed_job`** no longer flips failed `job_health_logs` rows to "retrying".
   - The flip hid every past failure of the job from defect intake and from the proactive engine's own trigger.
   - It now changes nothing, reports `success: false` / "Nothing was restarted", and schedules no verification.
9. **`sophie_csm:unlock_feature_temporarily`** refuses, in the `apply_discount` shape. It used to write a `featureOverrides` column that does not exist and that nothing reads.
10. **supportBrain playbook steps**:
    - `check_recent_issues` returned a constant `hasRecentIssues: true`. It now reports "not checked".
    - `identify_feature` / `generate_explanation` returned success and did nothing. They now report "not done".
    - A playbook that hits them takes its failure path. The default failure line no longer promises a person when the playbook cannot escalate.

**Proof (run, not read).**
- **New tests:** `tests/unit/supportRemedyHonesty.test.ts` (17 cases, real `executeSupportTool` and real `paxLearningService`) and `tests/unit/agentRemedyHonesty.test.ts` (8 cases, real `executeAction` and the support brain's `executeAction`). All 25 pass.
- **Red on the original:** with the server files stashed, 15 of 17 failed in the first file and 5 of 8 in the second. The ones that stayed green are the deliberate other-direction and vacuity cases:
  - `clear_cache` really clears;
  - an unchecked issue type is refused;
  - the job is in the registry;
  - the 7-day cap still holds;
  - `run_diagnostics` still succeeds.
- **Neighbouring tests:** every test file that names one of the five touched server files, 102 files / 1,621 tests, passed.
- **Gates run one by one:**
  - pass: `lint-reachability`, `check-no-fabrication`, `check-org-scoped-fetch`, `check-clock-reads`, `check-ledger-refs`, `check-boundaries`, `check-empty-update-set`, `check-status-vocabulary`, `lint-eslint-ratchet`, `lint-unchecked-mutation`, `check-measurement-defaults`, `lint-prompt-envelope`, `check-contract-adoption`;
  - `ratchet.mjs` passes after lowering its baselines;
  - `check-ghost-fields` passes after lowering its baseline and floor.
- **Ratchets lowered in the same commit, all measured:**
  - `as-any` 899 → 893;
  - `colon-any` 1236 → 1235;
  - `ghost-fields` baseline 35 → 34 (the `featureOverrides` ghost read);
  - ghost-fields vacuity floor `castsInScope` 470 → 460. The population fell 470 → 465 by exactly the five casts removed, measured on the base tree and on the change.
- **Test typecheck** (`tsconfig.tests.json`): no errors in any touched file. The ~148 errors already on main are untouched.

**Whole gate:** `npm run check` exit 0 on this head, run alone with its output redirected to a file (cloud lane, after verifying the claims above against the code and re-running a mutation: reverting `paxLearning.ts` alone turns 8 of the 17 tests red).

**Left as found / for the founder.**
- `supportBrain.executeAction("issue_courtesy_credit")` adds up to $2 of credits to an org with no person in the loop. That looks like a pricing concession, which the DO-NOT-DO list makes founder-only. It is out of scope here and flagged for a decision.
- `send_update_payment_link` returns `expiresIn: "1 hour"` for a Stripe billing-portal session. That lifetime was not verified against Stripe's documentation here.
- `fix_data_integrity_issue` still offers `duplicate_leads` / `broken_references`, which it has never checked. They are now refused in words instead of returning a bare `fixed: false`.
