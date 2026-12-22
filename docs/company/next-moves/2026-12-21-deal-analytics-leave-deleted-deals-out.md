## 2026-12-21 — Deal analytics leave deleted deals out

Cloud lane. This comes from the soft-delete survey made after #1579. Properties and deals are soft-deleted with `status: "deleted"`: `deleteProperty`'s cascade and `bulkDeleteDeals` set it, and the row stays. The page is the analytics page at `/analytics`, behind the Finance door.

**The defect.** `getDealMetrics` (`server/storage/analyticsRepo.ts`), served by `GET /api/analytics/deals`, read every deal row of the org. A deleted deal therefore:

- counted in "Total deals";
- drew its own "deleted" bar in the pipeline-by-stage chart, with its accepted amount, and a "deleted" row in the page's CSV export;
- moved "Average deal value": its amount went into the sum and its row into the count.

The Deals door's own list (`dealRepo.getDeals`, `getDealsPaginated`) has always left `ADMINISTRATIVE_DEAL_STATUSES` out. So the analytics page and the list disagreed about how many deals the org has.

## What changed

- **`server/storage/analyticsRepo.ts`.** The total query and the stage query now carry the deals list's own predicate, `notInArray(deals.status, [...ADMINISTRATIVE_DEAL_STATUSES])`. The average follows, because it divides the stage sum by the total.
  - Won (`closed`) and lost (`cancelled`) were already exact-status reads and are unchanged.
  - Legacy `closing` rows still count, and so would any off-vocabulary status, exactly as the list shows them. I chose the list's rule over `ALL_FUNNEL_DEAL_STATUSES` for that reason: the page's figures count the deals the list shows.

## Proof

- **New `tests/unit/dealMetricsLeaveDeletedDealsOut.realdb.test.ts`** (6 tests, real database). It drives the real route through `registerAnalyticsRoutes`.
  - The book org holds 8 live deals worth $420,000: 2 closed, 1 legacy closing, 1 in escrow, 3 negotiating and 1 cancelled. It also holds 4 deleted deals at $1,000,000 each.
  - Total 8, won 2, lost 1, win rate 66.7.
  - Five stages, with no "deleted" stage, each with its own count and value.
  - Average deal value $52,500.
  - An org whose only deals are deleted reads as zero, with no stages.
  - For three orgs, the total and the stage counts equal `getDeals` and `getDealsPaginated`'s own counts.
  - Another org's deals are not counted.
- **Red on main:** 5 of 6. The one green is the other-org isolation, which main already had.
- **Mutations: 7 of 7 red.** The file was restored and confirmed with `cmp` each time.
  - the total unfiltered;
  - the stages unfiltered;
  - the stages narrowed to the active statuses;
  - the total narrowed to the active statuses;
  - the stage query without its org predicate;
  - the total query without its org predicate;
  - the average folding the deleted deals back in.
- **Neighbours: 20 files, 288 tests, all pass** on a real database. These are the files naming `analyticsRepo`, the analytics route or page, `getDealMetrics`, the deal status vocabulary or `ADMINISTRATIVE_DEAL_STATUSES`, plus `monolithSplitPreservesPopulation`, `purposeLedgerCensus`, `routeManifest`, `orgScopedFetchCoverage`, `repoSweepsDeclareTheirBudget` and `rawSqlColumnsExist`.

## Left open

- **`GET /api/dashboard/sparklines`** (`server/routes-dashboard.ts`) has no client caller. Its pipeline series sums every deal except `cancelled`, which includes deleted and closed deals. It is unwired, so nothing shows it; recorded, not fixed.
- **No whole-server gate covers deal or property readers** the way `leadReadersSkipSoftDeleted` covers leads. By a rough count, about 141 of 159 deal reads and 195 of 223 property reads don't mention deletion. Many are by-id lookups or already status-filtered, so the count is an upper bound, not a defect list. A reader gate is the next step in this class, and its population would have to be enumerated first.
