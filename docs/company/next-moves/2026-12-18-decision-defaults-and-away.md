## 2026-12-18 — Decisions with defaults + safe when away (self-operation)

Self-operation program, slice "decision defaults". Two founder controls so AcreOS keeps running when the founder doesn't answer, and holds when the founder is gone.

**What shipped (draft PR from the cloud lane; Tom's landing seat lands it).**
- **Decisions with defaults.** Each decision class can be set to "apply the recommendation automatically after N days if I haven't acted". It is OFF for every class by default. You set it on the Decisions door (`DecisionDefaultsSection` on `/founder/decisions`), one class at a time or with "Turn on for all eligible kinds".
  - **Eligibility is structural.** `shared/decisions/defaultApply.ts` checks, in order: the class is not founder-tap-only; it is not a hard stop (the `doNothing` hard-stop check, which now also runs the executor's token-intent classifier, moved to `shared/decisions/hardStopIntent.ts`); its recommendation maps to a registered executor. Then the server lanes run: `checkHardGuardrails`, `isNeverPromote`, `matchHardStopHand` and `hasExecutor`.
  - **The hourly job re-checks eligibility every pass.** `decision_default_apply` (`server/jobs/decisionDefaultApplyJob.ts`, on the job roster) ignores the stored policy for any ineligible class. So a raw edit of the settings row cannot make a hard stop apply.
  - **Eligible today:** `critical_alert`, `churn_risk_intervention` and `support_escalation`.
- **Execution reuses `decisionsInboxService.approve`.** That is the founder's own approve path: the same executor map (now shared as `RECOMMENDATION_EXECUTORS`), the same confidence cascade and the same gates.
  - Each applied card records its provenance in `contextBundle.defaultApply`: outcome, after N days, which recommendation, which executor, the executor's detail, and whether it ran while you were away. `resolvedBy = default_after_days`. The decision log files these under Auto-handled.
  - If the executor did not run, the card goes back to pending, marked `not_executed`, and is never retried.
  - Cards with any financial impact, or a payload that trips a guardrail, are never applied. A founder deferral restarts the clock (`defer()` stamps `founderDeferredAt`).
- **"If you do nothing" tells the truth.** For an enabled class the sentence says what will happen and when. For a hard stop it always says the card waits forever.
- **Safe when away.** `server/services/founderAway.ts` and `shared/decisions/awayPosture.ts` compute away from founder-activity signals that are already recorded:
  - `audit_events` `mfa.pass`/`route` rows for /api/founder/* requests;
  - sign-in `last_seen_at`;
  - founder-resolved decisions;
  - `founder_audit` rows.

  No signal at all, or every signal unreadable, counts as away. The default is 3 days, adjustable on the Decisions door.
  - **While away,** defaults pause unless a class is marked "OK while I'm away". The autonomous decision executor also holds every card at the same gate position as the Pax pause kill switch. Held cards are stamped `contextBundle.heldForFounder`.
  - **Customers are unaffected.** No domain pause, no rejected work.
- **No new tables.** Both settings live in `platform_settings` (`decisions.default_apply_policies`, `founder.away_after_days`), seeded in `settingsSeeder.ts`. The table-count ratchet is strict, so the first draft's two tables and migration were removed.

**Not done: the Letter integration.** `founderBriefing.ts` and the Letter data module were off-limits to this slice. Wiring is two calls:
`const away = await awayStatus(); const held = await heldForFounder(away.away ? away.lastActivityAt : null);` (both from `server/services/founderAway.ts`, both never throw). Render `away.summary` and `held.count` / `held.items` ("You've been away N days — X items held for you"). The same data is served at `GET /api/founder/intelligence/decision-defaults` → `{ classes, away, held }`.

**Found, not fixed.**
- `support_escalation` approve payloads (`{ticketId, action:"resolve"}`) carry no `orgId`. `executeAction`'s cascade therefore refuses `resolve_stale_ticket`, so founder approvals of those cards never execute today. The default path records that honestly as `not_executed`.
- `feature_request_flagged` → `atlas_research:store_learning` has no registered executor, so approving it runs nothing. It is listed ineligible for that reason.
- `dunning_recovery` has a sentence but no producer.
- A founder tab left open and polling founder routes counts as activity (route signal).

**Composes with S1 (#1474).** This slice adds the `decision_default_apply` job. Whichever of the two lands second adds that job to `JOB_OUTPUT_REGISTER` (`server/jobs/jobOutputReaders.ts`) with its reader: the Decisions door reads `contextBundle.defaultApply`, and the decision log files it under Auto-handled.

**Bundle offset (founder `Total JS` ceiling 2310 KB).** This slice's Decisions-page code put the founder build at 2318 KB (measured with main `aa1021611` merged). The ceiling only goes down, so the offset is a retirement, not a raise:
- `/executive-dashboard` is retired. The page is deleted, both nav entries are gone, and the URL redirects to the Letter.
- It was an overlapping overview of the kind the four-door rule consolidates.
- Its headline "MRR" was a list-price roll-up from tiers, not the canonical `liveMrrDetail()` figure (#1477).
- Measured A/B on a full founder build. Terser `module: true` / `ecma: 2020` were tried first and save 0 bytes: Vite's terser plugin already sets `module` from the output format.
- **Carry:** `GET /api/founder/executive-dashboard` (in `server/routes.ts`, with five entries in `scripts/org-scope-route-widening.json`) now has no client caller. It is removed in a follow-up PR, kept separate so this PR's delta stays small.

**Next moves.**
1. Wire the Letter (two calls above).
2. Put `orgId` on support-escalation payloads so approvals (and defaults) of that class can execute.
3. Register an executor for `store_learning` if roadmap capture should ever be defaultable.
