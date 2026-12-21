## 2026-12-21 — The command palette's recent items leave deleted properties and deals out

Cloud lane. This is the second item from the soft-delete survey; the first is the deal-analytics entry of the same date. The surface is the command palette's "Recent" group (`client/src/components/command-palette.tsx`), which every customer can open from any page.

**The defect.** Properties and deals are soft-deleted by status, and both delete paths stamp `updatedAt`:

- `deleteProperty` sets the property to `"deleted"` and cascades the same status to its deals;
- `bulkDeleteDeals` sets deals to `"deleted"`.

`GET /api/recent-items` (`server/routes-organization.ts`) ordered properties and deals by `updatedAt` with no status predicate. So the thing a customer had just deleted came first. The palette shows the first two properties and the first deal, which meant a just-deleted deal was the only deal it offered. Leads were already right: they read `deletedAt`.

## What changed

- **`server/routes-organization.ts`, `/api/recent-items`.** Each type now reads its own list's rule:
  - properties use `getProperties`' `status != 'deleted'`, written `ne(properties.status, "deleted")`;
  - deals use `getDeals`' `notInArray(deals.status, [...ADMINISTRATIVE_DEAL_STATUSES])`.

## Proof

- **New `tests/unit/recentItemsLeaveDeletedOut.realdb.test.ts`** (5 tests, real database). It drives the real route through `registerOrganizationRoutes`.
  - **Setup.** The book org holds six live properties, each with a live deal. A seventh property is deleted through `storage.deleteProperty`, which also takes its deal. One more deal is deleted through `storage.bulkDeleteDeals`. The deletions run last, so they carry the newest `updatedAt`. Another org holds one property with one deal.
  - The deletions really happened through the product's paths: two deleted deals and one deleted property.
  - Five properties come back, all live.
  - Five deals come back, all live.
  - Every listed item is one that `getProperties` / `getDeals` would show.
  - The other org reads only its own property and deal.
- **Red on main:** 3 of 5. The two greens are the setup check and the one-org check, which main already met.
- **Mutations: 6 of 6 red.** The file was restored and confirmed with `cmp` each time.
  - the property predicate dropped;
  - the deal predicate dropped;
  - the property query without its org predicate;
  - the deal query without its org predicate;
  - the property predicate on the wrong status;
  - the deal predicate on the wrong status.
- **Neighbours: 43 files, 825 tests, all pass** on a real database. These are the files naming `routes-organization`, `recent-items`, the command palette or `ADMINISTRATIVE_DEAL_STATUSES`, plus `monolithSplitPreservesPopulation`, `purposeLedgerCensus`, `routeManifest`, `orgScopedFetchCoverage`, `repoSweepsDeclareTheirBudget` and `rawSqlColumnsExist`.

## Left open

- **`GET /api/night-cap/snapshot`** is mounted, and the page that read it was removed (Lens 4 Fix 4). It still computes a "freedom meter" from `monthlyExpenses = 5000`, a constant no customer entered, and from that derives `freedomPercent`, `distanceToFreedom` and the "tomorrow's one thing" suggestion. No client renders it today. It is a fabricated figure on a live endpoint, and it is the next slice in this lane.
- **The deal and property reader gate** stays as recorded in the deal-analytics entry.
