## 2026-12-21 — The Map door's "Your counties" reads the live inventory, most-held first, and says when it is partial

Cloud lane. This is the fourth item from the soft-delete survey; the deal-analytics, recent-items and night-cap entries of the same date are the others. The surface is the county market-heat panel on the Map door (`client/src/components/maps/MarketHeatPanel.tsx`).

**The defect.** `GET /api/market-heat/my-counties` (`server/routes-market-heat.ts`) built "Your counties" from an unordered `SELECT DISTINCT county, state` over every property row of the org, then cut the result at 50. Three things followed:

- **A deleted parcel's county was still "yours".** `deleteProperty` only sets the status to `"deleted"`.
- **An org whose parcels were all deleted got county cards** instead of the panel's "No counties in your inventory yet" empty state.
- **A book spread over more than 50 counties saw an arbitrary 50.** Postgres' DISTINCT order happened to be alphabetical, so it was the alphabetically first 50, not the ones the customer holds most in. Nothing said any were missing.

## What changed

- **`server/routes-market-heat.ts`.**
  - The query counts the org's parcels per county, using the properties list's rule (`status != 'deleted'`).
  - It orders by that count, most first, with ties broken by state and then county.
  - It keeps the 50 cap (`MY_COUNTIES_CAP`) and adds `totalCounties` to the response.
- **`MarketHeatPanel.tsx`.** When `totalCounties` exceeds the list, a line reads "Showing the N counties where you hold the most parcels, of M in your inventory." (`text-market-heat-scope`). A whole list shows no line.

## Proof

- **New `tests/unit/marketHeatYourCountiesAreLiveInventory.realdb.test.ts`** (5 tests, real database). It drives the real route.
  - **Setup.** The book org holds 52 live counties, and the alphabetically last two hold the most parcels. A small org holds one live county plus a county held only by parcels deleted through `storage.deleteProperty`. A third org's parcels are all deleted, and a fourth is the isolation control.
  - Deleted-only counties are not listed.
  - The all-deleted org reads zero counties.
  - The book reads 50 of 52, with `totalCounties` 52.
  - The order is C52, C51, then C01..C48. An alphabetical or DISTINCT-sorted cut would list C01..C50 instead.
  - The isolation org reads only its own county.
- **New `tests/unit/marketHeatPanelSaysWhenPartial.test.tsx`** (2 tests). It renders the real panel with a partial list and with a whole one.
- **Red on main:** 5 of 5 on the route and 1 of 2 on the panel. The panel's green is the whole-list case, which main rendered the same way.
  - Two of the route checks first passed on main by coincidence: an arbitrary cut happened to drop the deleted county, and DISTINCT came back alphabetical, matching the original fixture. I rebuilt the fixture so neither can pass by luck.
- **Mutations: 9 of 9 red.** Each file was restored and confirmed with `cmp`.
  - Route:
    - deleted parcels counted;
    - alphabetical cut;
    - total equal to the page;
    - uncapped;
    - no org predicate;
    - fewest parcels first.
  - Panel:
    - no scope line;
    - a scope line on a whole list;
    - the total read from the list.
- **Neighbours: 12 files, 254 tests pass,** run on the real database. Besides the two new tests, they cover `failedIsNotEmpty` (all three files), `crossOrgDataIsOptIn`, `serverEmittedLinksResolve`, `routeManifest`, `monolithSplitPreservesPopulation`, `purposeLedgerCensus`, `orgScopedFetchCoverage` and `rawSqlColumnsExist`.

## Left open

- **Sample parcels still count as inventory here.** The onboarding checklist leaves sample parcels out (`notSampleProperty`); this panel does not. Whether a sample parcel's county is "yours" is a product reading, so I left it unchanged.
- **County names are grouped as written.** "Travis" and "travis" are two counties.
