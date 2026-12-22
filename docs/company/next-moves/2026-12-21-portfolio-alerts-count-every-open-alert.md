## 2026-12-21 — Portfolio alerts are counted over every open alert

Cloud lane. This is one item in DEFECT-0171's client population (portfolio alerts, cap 50), from the survey in #1573. The Portfolio page sits behind the Finance door (the `/money` Portfolio tab).

**The defect.** `GET /api/ai/portfolio/alerts` returns the 50 worst-first alerts. The Portfolio page stated every alert figure from the length of that list:

- the "N active" badge;
- the four severity pills (critical, high, medium, low);
- the "And N more alerts…" line.

An org with 60 active alerts read "50 active" and "And 45 more alerts…". The pills counted only the alerts that made the page: with 7 critical, 13 high, 25 medium and 15 low, the low pill read 5. The sentinel's alert summary (`generateAlertSummary`) did the same. Its "Your portfolio has N active alert(s)" line and its per-severity and per-type totals came from the capped list, both in the model prompt and in the fallback text.

## What changed

- **`server/services/portfolioSentinel.ts`.**
  - The filter `getActiveAlerts` uses now lives in one `activeAlertConditions` helper.
  - New `countActiveAlerts(orgId, filter)` counts the matching alerts by severity and type over every row, using the same conditions.
  - `generateAlertSummary` states its totals from those counts. The worst-first page is still the sample whose titles it quotes.
- **`server/routes-ai-operations.ts`.** `GET /api/ai/portfolio/alerts?withTotal=1` answers `{ alerts, total, bySeverity }`, counted with the list's own `status` and `severities` filter. Without `withTotal` the response is still the bare array that the founder AI console (`AiOperationsPanel`) reads. Its file, and the founder bundle (28 bytes of headroom), are untouched.
- **`client/src/pages/portfolio.tsx`.**
  - The page reads `withTotal=1` under its own query key, `["/api/ai/portfolio/alerts", "active-with-total"]`. Before this, it cached its active-only fetch under the same key the founder console uses for a different fetch, so whichever loaded first served the other. The prefix still lets a scan or a dismiss invalidate both.
  - The badge, the severity pills, the "more" line and the empty state read the counts. The list still shows the five worst.

## Proof

- **New `tests/unit/portfolioAlertsCountEveryOpenAlert.realdb.test.ts`** (5 tests, real database). The book org holds 60 active alerts (7 critical, 13 high, 25 medium, 15 low), 4 acknowledged (low) and 5 dismissed. Another org holds 8 active critical alerts.
  - `withTotal=1` counts 60 with the exact severity split, while the list holds the worst-first 50 from the book org only.
  - Without `withTotal` the response is the bare 50-row array.
  - The counts follow the list's filter: 64 open by default (active plus acknowledged), and 20 under `severities=critical,high`.
  - The summary says "Your portfolio has 64 active alert(s).", 7 critical and 13 high.
  - An org with no alerts counts zero and reads healthy.
- **New `tests/unit/portfolioPageCountsEveryAlert.test.tsx`** (3 tests). It renders the real Portfolio page against a served payload of 50 listed alerts out of 60:
  - "60 active", with the pills reading 7 critical, 13 high, 25 medium and 15 low;
  - five alert cards;
  - "And 55 more alerts…".
  - A whole list shows no "more" line, and zero reads as the healthy empty state.
- **Red on main:** 7 of 8. The one green is the bare-array case, which main serves the same way.
- **Mutations: 10 of 10 red.** Each file was restored and confirmed with `cmp`.
  - Server:
    - the org predicate dropped from the shared filter;
    - the count ignoring the filter;
    - the total counting groups rather than rows;
    - the summary capped at 50;
    - the route dropping `status` from the count.
  - Client:
    - the badge from the list's length;
    - the low pill from the list;
    - the "more" line from the list;
    - the page not asking for the total;
    - the empty state keyed to the list.
- **Neighbours: 27 files, 385 tests, all pass.** That is every test naming the sentinel, the AI-operations routes, the portfolio alerts route or the Portfolio page, plus `purposeLedgerCensus`, `repoSweepsDeclareTheirBudget`, `routeManifest`, `rawSqlColumnsExist` and `chartKitRender`. `lint:org-fetch` passes with the org predicate in the shared filter helper.

## Left open

- **The query-key split is not pinned by a test.** No test shows the page and the founder console sharing a cache; the change rests on the reading above.
- **`getPortfolioHealthScore` has no caller.** It also counts from the capped list. It is unwired, so it states nothing to anyone; whether to delete it or wire it is not this slice.
- **`GET /api/portfolio-sentinel/alerts` drops its filters.** It passes `severity`, `alertType` and `propertyId` keys, but the service reads `severities` and `alertTypes` (arrays), so the first two are silently ignored. No client calls the router. Recorded, not fixed.
- **The rest of DEFECT-0171's client population** stays as listed in the 2026-12-21 notes-pipeline entry, less this item. The Map status pips wait on #1557, which holds `PersonaMapStrip.tsx`.
