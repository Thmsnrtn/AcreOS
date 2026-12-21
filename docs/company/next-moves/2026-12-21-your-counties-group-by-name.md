## 2026-12-21 — The org's counties are one list, by one rule: live parcels, one county however its name was typed

**Session:** cloud lane. **Branch:** `claude/your-counties-group-by-name-1797866051`. Proposed in desk comment 7916818271; the desk handed it to the cloud lane in 7917354006 ("take the Map door fix").

## What was wrong

Three places built "the counties this org holds", each with its own `GROUP BY (state, county)` over the raw columns.

**1. The Map door's "Your counties"** (`GET /api/market-heat/my-counties`; #1583 had already removed deleted parcels from it).
- "Travis", "TRAVIS" and " travis " were three cards, each holding part of one county's parcels.
- Most-held-first was ranked per spelling, so a county typed three ways could sit below a smaller one typed one way.
- `totalCounties` counted spellings, not counties.
- A state typed "tx " was its own group. It was upper-cased only after grouping, so the screen showed two "TX Travis" cards.
- The heat lookup matched the rollup's county by exact string. An org that typed "Travis" saw "no data" for a county the network rollup stored as "TRAVIS".

**2. The monthly market report's portfolio counties** (`marketReportGenerator.getPortfolioCounties`, reached from `routes-market-intelligence.ts`).
- It had the same spelling split.
- It never left out deleted parcels, so a county the org had walked away from was still printed as "your" county, with its deleted parcels counted.

**3. `prospectIntelligence.scanOrganizationCounties`** had the same raw grouping, and padded every county with invented figures:
- `avgMotivationScore: 45`;
- `averagePricePerAcre: 2500`;
- `dealsClosedLast90d: 0`;
- `opportunityDensity: "MEDIUM"`;
- `estimatedDelinquentParcels: parcels × 3`.
- It had **no production caller**. It was reachable only through the `prospectIntelligenceService` object, which nothing imports. That is dead code holding fabricated numbers, so it is **deleted** with its interface, rather than fixed.

## What changed

**`server/services/inventoryCounties.ts` → `orgInventoryCounties(orgId)`, the one rule:**
- live parcels only (`status != 'deleted'`);
- grouped by `upper(trim(state))` and `lower(trim(county))`;
- blank names are not a county;
- the name shown is the spelling most of the parcels use (`mode()`);
- most-held first, ties alphabetical on the folded name.

**Adopters:**
- `routes-market-heat.ts` calls it.
- `marketReportGenerator.getPortfolioCounties` calls it and cuts at 20, as before. Its now-unused db, schema and drizzle imports are removed.

**`latestRollup` (Map door)** matches the rollup's county case-folded and trimmed, and its state trimmed and upper-cased. If two spellings both cleared the floor in the latest period, the larger cohort is shown. What may be shown is unchanged: a rollup row exists only at or above the floor the job enforces, and the org scope still only picks *which* counties to list.

## Proof

**`marketHeatYourCountiesAreLiveInventory.realdb.test.ts`: 8 tests, 3 new.**
- One county typed four ways, 4 parcels, including state "tx ", against another county typed one way with 3 parcels. Expected: two cards, Travis first, `totalCounties` 2, the majority spelling shown. Blank county and blank state rows are not cards.
- A rollup stored as "TRAVIS" is found for "Travis", with cohort 7.
- `orgInventoryCounties` returns exactly that list with live counts. It returns `[]` for an org whose parcels are all deleted.

**`orgCountyListsShareOneRule.test.ts` (new), a gate over every server file.**
- No query may group ONE org's parcels by raw county outside the rule.
- The unit is the query (`db|tx.select…` up to the `groupBy`), not the file.
  - The first file-level draft flagged `dataNetworkVisibility.ts`. There a cross-org consent benchmark groups by county, and an unrelated query in the same file reads one org. That is not this defect, so the predicate was narrowed and a canary for that exact shape added.
  - A groupBy with no query start before it is counted, never skipped.
- Canaries check that the forbidden shape is recognised in both argument orders and under `tx`. A cross-org rollup stays legal beside a one-org read, in either order.
- Each adopter calls the rule.
- The invented scan stays deleted.

**Red on main:** the Map door spelling tests fail on main. Restoring any of the three files to main is red (M1–M3 below).

**Mutations: 7 of 7 red.**
- M1: the market-heat route restored to main.
- M2: the report restored to main.
- M3: the prospect scan restored.
- M4: the helper keeps deleted parcels.
- M5: the county key is case-sensitive.
- M6: least-held first.
- M7: the state key is raw.

**Neighbours.** Every test naming the market report, prospect intelligence, market heat, the market-intelligence or data-intelligence routes, or the rollups: **17 files / 280 tests**.

**CI follow-up (shard 3 on `c13487b58`):** the new gate reads every file in the repository, so `repoSweepsDeclareTheirBudget` requires it to declare `REPO_SWEEP_TIMEOUT_MS`. It now does. That gate was red on the old head and is green on the new one (13/13 across both files).

**`npm run check`:** rc 0. The first run failed only on a stale-high reachability baseline: deleting the dead `scanOrganizationCounties` export took internal-only exports from 1193 to 1192, so `scripts/ratchets/reachability.json` is lowered to 1192 in this commit, with a note. No baseline raised.

## Left open

- **The network rollup job splits spellings too.** `countyRollupJob.ts` `findCandidateCounties` groups `parcel_observations` by raw `(state, county)`, then trims. Case is not folded.
  - Splitting only makes each cohort SMALLER, so it cannot publish below the floor. It is a coverage loss, not a privacy leak.
  - Folding merges cohorts across orgs and changes what clears the floor. That is for the desk to schedule.
- **`/api/market-heat/browse`** has the same case-sensitive `DISTINCT ON (county)`. It follows once the job folds.
- **Other county groupings I did not touch, because they are not one org's inventory list:**
  - `communityIntelligence.ts` (closed deals, cross-org);
  - `dataNetworkVisibility.ts` (consent rollups);
  - `forecasting/saturation.ts`;
  - `coverageLedger.ts`;
  - `providerIntelligence.ts`;
  - `publicCountyGuide.ts`;
  - `routes-founder-coverage.ts`.
  - `tax/taxWatches.ts` already folds county case.
  - The same spelling question applies to each. Each needs its own read before anyone calls it a defect.
- **The market report gathers its sections with `Promise.allSettled`.** A failed portfolio read prints as "no portfolio" rather than as an error. Not touched here.
