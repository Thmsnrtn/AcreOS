## 2026-12-18 — agent-data resolvers never invent numbers

**Why.** The self-operating loop runs on `server/services/agentDataResolvers.ts`. Its output feeds the agent prompts, the morning briefing, the CEO command bridge and the proactive engine. Each resolver runs its queries under `Promise.allSettled`, and a query that could not run used to come back as `: 0`. The effect was that an outage read as an all-clear: zero critical alerts, zero failed jobs, zero churn risk, zero paying orgs. Rates did the same over empty denominators:
- a day with no job runs read "100% success", so a dead scheduler looked healthy;
- a week with no resolved tickets divided by an invented `|| 1` and reported one resolved ticket;
- zero paying orgs read "0.00% churn";
- AI cost per org read 0 cents.

`shield_legal` was worse. On every call it returned "Compliance monitoring active. No regulatory changes detected" with a fresh audit timestamp, and nothing monitors regulatory change at all.

**What changed.**
- **Unreadable is null.** Every resolver field now uses `settledNumber()`, which returns null for an unread query.
- **Rates.** Every rate now uses `pct()`, which returns null when either side is unmeasured or the denominator is zero. `churnRate30d` keeps its two-place string and `aiCostPerOrgCents` its integer, but both are null when unmeasured.
- **Shield.** `shield_legal` now says `complianceStatus: "not_monitored"`, sets `lastAuditCheck: null`, and its note says compliance is unknown.
- **Keys and consumers.** Key names are unchanged, so `agentResolverKeysAreDeclared` stays green. Consumers already guard with `typeof === "number"`, and the proactive engine's `> 0` checks are false on null.

**Proof.**
- New gate: `tests/unit/agentResolversNeverInventNumbers.test.ts`. It is behavioural: it runs every resolver, with the population parsed from the registry and a floor of 10, in two worlds.
  - UNREADABLE (every query rejects): no number, numeric string or list may be returned.
  - EMPTY (no rows): every rate-shaped key must be null. Keys are derived, with a floor of 7.
  - Two more cases: the resolved-ticket denominator must be the real count, and Shield must claim no monitoring.
- On the old code the gate was red with 33 offenders and 4 failing tests. With the fix it is green. The neighbouring resolver gates pass, 85/85 across 6 files.
- Mutations: each of these turns the gate red, 6/6:
  - unread → 0;
  - empty rate → 100;
  - `|| 1` denominator restored;
  - Shield set back to "active";
  - atlas unread jobs → `[]`;
  - churn → `"0.00"`.
- colon-any 1243 → 1237 by measurement: the six `(j: any)` filters are gone.

**Not done.**
- `sentinel_devops` keeps its own job-log handling. It was already null-honest on this stack.
- Nothing yet ALARMS on "no job runs in 24h". A job cannot reliably report that the scheduler it runs on is dead; the nightly self-test and ops-watch are the right owners for that.
- colon-any composes with #1486, which lowers 1243 → 1242 on the #1475 stack. Whichever lands second re-measures.
