## 2026-12-18 — Every founder MRR reader is liveMrrDetail() (Forge, CEO bridge, briefing, BI, MRR at risk, Bridge, /api/founder/pulse; gate)

Stacked on `claude/digest-mrr-is-subscription-1797590000` (the note-payments fix). That entry's "Not done 1" is this one.

- **Why.** Several founder readers of AcreOS MRR still did not use `liveMrrDetail()`:
  - The `forge_revenue` agent resolver and `GET /api/founder/intelligence/business-intelligence` summed `organizations.monthly_price_cents`. That column does not exist in `shared/schema` or in any migration.
    - In the resolver, `Promise.allSettled` turned the throw into `mrrCents: 0`. So Forge, every prompt that reads the resolver (chronicle, compass, debates, war rooms), the morning briefing ("Revenue data loading") and the CEO command bridge ("MRR: $0") all reported zero, whatever the subscriptions were.
    - `/business-intelligence` returned 500 on every call. Its NRR also hard-coded upgrades and downgrades to 0 and returned 100% when MRR was 0.
  - `mrrAtRiskCents = 0` was hard-coded. It sits in **`GET /revenue-protection`**, not `/churn` as the hand-off said. `/churn` has no MRR figure.
  - `GET /api/founder/pulse` (`routes-founder-pulse.ts`) served `const MRR_CENTS = 0` as MRR and as the OKR progress.
  - The Bridge hero (`/founder/bridge`) re-derived MRR inline. It used "today's orgs minus those created in the last 30 days" as last month's MRR, and drew a 30-day "history" rebuilt backwards from today's subscriptions.
  - The CEO bridge and the briefing read `mrrGrowthPct` and `criticalChurnOrgs`, keys no resolver returns. So they always said "At-risk accounts: 0" / "No accounts at risk", and the briefing could declare `allClear`.
  - `paid-data-readiness` repeated `liveMrrDetail`'s loop inline.
- **What changed.**
  - `liveMrrDetail()` now also returns `perOrgCents`: the same price arithmetic per active org, summing exactly to `cents`. MRR at risk reads it, so there is no second price table.
  - New pure helpers in `mrrTrajectory.ts`, each with production callers:
    - `describeListPriceMrr(cents)` gives "$X MRR at list price (billed, not collected)", or "MRR not measured". It is used by the CEO bridge, the briefing fallback and the headline prompt.
    - `listPriceMrrHero()` builds the Bridge hero from real `mrr_snapshots` only. The change is measured against a snapshot at least 30 days old; with none, there is no change.
  - The forge resolver returns `listPriceMrrCents`, `listPriceArrCents`, `mrrBasis` and `mrrLabel` (null when unreadable). The unlabelled `mrrCents` / `mrrDollars` / `arrCents` / `arrDollars` are gone.
  - `/business-intelligence` returns `mrrCents`/`arrCents` from `liveMrrDetail()` (null when unreadable) with the label, and `nrr: null` with a reason.
  - `/revenue-protection` returns `mrrAtRiskCents`: per-org list price summed over distinct red/critical orgs, or null when unreadable. It also returns `mrrAtRiskOrgs` and the label.
  - `/api/founder/pulse` returns `mrrCents`, `mrr` and `progressPct` from `liveMrrDetail()`, null when unreadable, with the label.
  - Bridge: the hero `label` is the list-price label and `valueCents` is null when unreadable. `bridge.tsx` renders "not measured".
  - The CEO bridge and the briefing read `listPriceMrrCents` and `orgsAtChurnRisk`. An unmeasured churn count is "not measured", and is no longer an all-clear.
  - `BusinessIntelligence.tsx` (not mounted anywhere) now handles null values, shows the label and has a `QueryErrorState`.
- **Choice on MRR at risk.** It is derived, not null, because the code supports it cleanly. The canonical per-org figure already existed inside `liveMrrDetail`'s loop, so exposing it as `perOrgCents` reuses the one price table, with no duplication and no new query.
- **Gate.**
  - `founderMrrIsNeverNotePayments.test.ts`: 27 tests (was 21). It now also declares its sweep budget, which it lacked.
    - (a) While `organizations` defines no `monthly_price_cents`, no comment-stripped server source names it. It walks 1,801 files, with a floor of 1,750 and a per-file vacuity check.
    - (b) Six readers call the imported `liveMrrDetail()`.
    - (c) Nothing named `mrrAtRisk*` in `/revenue-protection` is assigned a literal 0.
    - (d) A consumer of `resolveAgentData("forge_revenue")` reads only keys that the resolver's return literal declares. The population is derived, with a floor of 4.
    - (e) Prose and prompts render MRR through `describeListPriceMrr()`.
  - `founderMrrReadersAreCanonical.test.ts`: 16 behavioural tests. They drive the real resolver, the CEO bridge end to end, `/business-intelligence`, `/revenue-protection`, `/api/founder/bridge`, `/api/founder/pulse` and the real `liveMrrDetail().perOrgCents` over a fake DB.
  - 15 mutations went red. A comment naming `monthly_price_cents` stays green, as intended.
- **Ratchets.**
  - `as-any` 921 → 912: the eight `(forgeData as any)` reads, plus `[] as any[]` in the Bridge.
  - Ghost-fields floor `castsInScope` 480 → 470: measured 484 on the base tree and 476 after, exactly those eight. The ghost count stays at 35.
  - Inline-provenance: no change in this PR. The parent branch's commit `d0fed2058` cured its own stale `MRRTrajectory.tsx` entry and lowered the floor 180 to 179. Measured on this tree it is still 179 lines / 56 files, so this PR leaves the floor where it is.
- **Not done / next.**
  1. `server/services/financialForecaster.ts` `projectMRR()` (CEO bridge "show_forecast", `calculateRunway`, `calculateUnitEconomics`) still rebuilds six months of MRR "history" backwards from today's paying orgs. It ignores billing interval, then forecasts six months ahead with confidence bands and a default 30% variance. It should take its current figure from `liveMrrDetail()` and its history from snapshots, and its forecast should be removed or labelled as an extrapolation.
  2. The morning briefing reads `sentinelData.healthyJobs` / `failedJobs`, but the sentinel resolver returns `jobsHealthy` / `jobsFailed`. So it prints "All 0 jobs healthy", `jobsFailed` is always 0, and `allClear`/`healthScore` ignore failed jobs. The template fallbacks "Metrics trending normally." and "Financials on track." are fixed strings. Gate (d) should be generalised from forge to every resolver.
  3. Inline copies of the price loop remain: the `routes-founder-money.ts` cohort table, `jobs/costOptimizer.ts` (whose `mrrUsd` is read by `/founder/cost`), `jobs/customerConcentration.ts` and `services/unitEconomics.ts`. They can read `perOrgCents`.
  4. `/api/founder/pulse` still serves `BURN_RATE_CENTS = 2400` and `decisionsWaiting: 0` as constants. No client caller was found for it, and none for `/business-intelligence` or `/revenue-protection`. `BusinessIntelligence.tsx` and `ChurnIntelligence.tsx` are imported nowhere.
  5. `rawSqlColumnsExist.test.ts` could not see `SUM(monthly_price_cents)`, because its bare-column arm requires a comparison operator. Widening it to aggregate arguments would have caught this class.
