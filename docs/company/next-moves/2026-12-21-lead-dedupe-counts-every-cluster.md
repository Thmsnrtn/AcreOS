## 2026-12-21 — Lead dedupe counts every duplicate cluster

Cloud lane. This is one item in DEFECT-0171's client population (leads-dedupe clusters, cap 100), from the survey in #1573. The page is the leads cleanup tool at `/leads/dedupe`.

**The defect.** `findDuplicateClusters` returned the 100 largest clusters, and `GET /api/leads/duplicate-clusters` sent exactly that list. The page header, "N clusters found · M duplicates ready to merge.", counted that list. A book with 106 clusters read "100 clusters found", and the duplicate count missed every cluster past the 100th. Nothing said the list was partial.

## What changed

- **`server/services/leadDedupeScanner.ts`.** `findDuplicateClusters(orgId)` returns every cluster, largest first. Its `limit` option is gone; the route was its only production caller and never passed one.
- **`server/routes-leads.ts`.** The route counts every cluster, sends the 100 largest (`DUPLICATE_CLUSTER_LIST_CAP`), and returns `totalClusters` and `totalDuplicates`.
- **`client/src/pages/leads-dedupe.tsx`.**
  - The header states the totals (`text-dedupe-totals`).
  - When the list is partial, a second line says "Showing the N largest. Merge these to see the rest." (`text-dedupe-scope`).
  - The empty state reads the total.

## Proof

- **New `tests/unit/leadDedupeCountsEveryCluster.realdb.test.ts`** (4 tests, real database). The book org holds 105 same-phone pairs and one same-phone trio (106 clusters, 107 duplicates). Another org holds one pair.
  - The route counts 106 and 107, lists 100, and leads with the trio, all from the book org.
  - The scanner itself returns all 106, largest first.
  - The one-pair org lists it whole.
  - An org with no duplicates counts zero.
- **New `tests/unit/leadDedupePageCountsEveryCluster.test.tsx`** (3 tests). It renders the real page:
  - "106 clusters found · 107 duplicates ready to merge." plus the scope line, from a list of 2;
  - a whole list with no scope line;
  - the clean empty state.
- **The existing scanner tests still pass unchanged:** `ownerWithManyParcelsIsNotADuplicate` and `leadReadersSkipSoftDeleted`. Together with the new files that is 39 tests.
- **Red on main:** 6 of 7. The one green is the empty state, which main rendered the same way.
- **Mutations: 9 of 9 red.** Each file was restored and confirmed with `cmp`.
  - Server:
    - the scanner capping at 100;
    - `totalClusters` capped;
    - `totalDuplicates` from the page;
    - the response list uncapped;
    - smallest clusters first.
  - Client:
    - the cluster count from the list;
    - the duplicate count from the list;
    - no scope line;
    - the scope line on a whole list.
- **Neighbours: 56 files, 1,020 tests, all pass.** These are the files naming the scanner, the route, the page or `routes-leads`, plus `purposeLedgerCensus`, `repoSweepsDeclareTheirBudget`, `routeManifest` and `orgScopedFetchCoverage`, on a real database.

## Left open

- **The scan reads at most 50,000 live leads,** with no order, so a larger book is scanned partially and the page cannot say so. That is a population question at a size no org has reached; recorded, not fixed.
- **`totalDuplicates` sums over clusters, as the page always did.** A lead that matches two different clusters (by phone with one set, by email with another) counts in both.
- **The rest of DEFECT-0171's client population** stays as listed in the 2026-12-21 notes-pipeline entry, less this item.
