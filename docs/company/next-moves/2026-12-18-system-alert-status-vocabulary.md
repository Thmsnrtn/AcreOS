## 2026-12-18 — system_alerts has one status vocabulary (self-operation: alerts the founder can trust)

**The defect.** `system_alerts.status` is free text. Writers and readers spelled it independently, and they disagreed.

- The autonomous health monitor wrote `"open"`, a value outside the documented `new / acknowledged / resolved / dismissed`.
  - Its alerts could never be acknowledged: acknowledge only moves `"new"`.
  - Root-cause never saw them: it reads `"new"`.
  - The founder's critical-alert count compared against `"open"`, so it counted ONLY the monitor's alerts and missed every other critical alert.
- Seven inserts were broken: six agent executors in `server/services/agentActionExecutors.ts` (ledger `flag_anomaly`, oracle `flag_metric_anomaly`, compass `create_feature_request`, shield `flag_compliance_issue` and `flag_compliance_risk`, crucible `flag_quality_issue`) and `agentRateLimiter.checkVolumeAnomaly`.
  - Each wrote `status: "active"` with no `type`, which is NOT NULL, under `} as any`.
  - The six executor inserts threw on every call, so the agents' "flag this" actions have never produced an alert. The seventh would throw if called, but nothing calls it (below).

**What landed.**
- `shared/alerts/systemAlertStatus.ts` spells the vocabulary once.
  - The legacy `"open"` is a read-only alias inside `UNRESOLVED_SYSTEM_ALERT_STATUSES_FOR_READ`.
  - Every production read of a status SET consumes that list: the monitor's dedupe, the founder critical count, both unitEconomics dedupes (which had restated `["new","acknowledged"]` and missed legacy `"open"`), and the sentinel_devops "open alerts" figure (which had restated `('new','open')` in a sql template and missed `"acknowledged"`, so its count now includes acknowledged alerts).
- The monitor now writes `"new"`.
- The seven inserts now carry `type` (mirroring `alertType`, as `alerting.ts` does) and `status: "new"`, and their `as any` casts are gone.
  - as-any baseline: 906 → 899, measured.
- `tests/unit/systemAlertStatusVocabulary.test.ts` walks every comment-stripped `.ts` file under server/ and shared/ and holds three shapes to the vocabulary:
  - every `systemAlerts.status` comparison;
  - every `status:` written by `.insert/.update(systemAlerts)`;
  - raw SQL naming `system_alerts`;
  - the column interpolated into a drizzle `sql` template (`${systemAlerts.status} …`), which never spells `system_alerts` and so was invisible to the raw-SQL shape. That is how the sentinel_devops list escaped.
  - Every read of a status SET (`inArray`/`notInArray`, or an `IN` list) must be `[...UNRESOLVED_SYSTEM_ALERT_STATUSES_FOR_READ]`. A per-member floor names the four files this slice fixed.
  - Unclosed write spans are counted and must be zero.
  - Floors exist for files, comparisons and write spans.
  - Mutations M1–M8 each turn it red: monitor writes open, route compares open, rate limiter writes active, raw SQL writes open, "open" added to the vocabulary, unitEconomics restates its list, the resolver goes back to its sql `IN` list, and support-tickets compares `${systemAlerts.status} != 'closed'`.
- Reachability: no baseline change.
  - `UNRESOLVED_SYSTEM_ALERT_STATUSES` is module-private.
  - The two test-read vocabulary lists are allowlisted as TEST-ONLY VOCABULARY, with revocation.

**Left for the founder.** Existing rows stored as `"open"` are still read as unresolved. Normalizing them to `"new"` is a data repair, and data repairs have needed founder word (precedent 0329).

**Noticed, not done.**
- Nothing imports `server/services/agentRateLimiter.ts` at all, so `checkRateLimit`, `checkVolumeAnomaly`, `checkDeadMansSwitch` and `checkDataBoundary` never run. Its insert is fixed so it is correct when wired. Wiring it into the agent action path, or deleting it, is a separate decision.
- The monitor's 24h dedupe window is unchanged.
