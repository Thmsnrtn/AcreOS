## 2026-12-21 — Properties and deals are deleted by status; their deleted_at is never written, so nothing reads it

Cloud lane. Unticketed core residue under the desk's approved fallback. It is the same class as #1580 and #1581 (deleted rows in customer-visible reads), found while surveying the subdivision readers.

## The defect

Properties and deals are soft-deleted by STATUS.
- `storage.deleteProperty` (which cascades the property's deals), `bulkDeleteProperties` and `bulkDeleteDeals` set `status = 'deleted'` and nothing else.
- Both tables also carry a `deleted_at` column, and nothing in the server writes either one. This was checked by hand and is now asserted by the gate's premise test.

So every read that excluded deleted rows with `deleted_at IS NULL` excluded nothing. The new gate found **27 such reads in 15 files** (13 on properties, 14 on deals).

**Live defects.** In these reads, nothing else in the predicate kept a deleted row out. Each is proven on a real database below.
- **Subdivision rollup** (`GET /api/parcels/:id/subdivision`) listed a deleted lot as one of the parent's lots.
- **Subdivider dashboard** (`GET /api/subdivider/dashboard`) counted deleted lots. It also counted, and added the purchase price of, a deleted parent and a parent whose only lots were deleted.
- **Global search** (⌘K, ranked and fallback) found deleted properties and deleted deals.
- **Offline map pack** (`GET /api/maps/offline-pack`) shipped deleted parcels.
- **First value** read a deleted, priced deal as "you have underwritten a deal".
- **The wire-fraud check** ran against a deleted deal.
- **Not separately proven, same shape:**
  - Pax's wholesale tools loading a deal or property by id;
  - seller follow-ups by deal id;
  - the disposition packet's acquisition deal;
  - buy-box triage's deal rows;
  - collateral watch's properties.

**Decoration.** In these reads, a status predicate already kept deleted rows out, so the `deleted_at` term did nothing either way. They are switched to the canonical predicate so that one rule reads one way:
- entity portfolio (`status = 'owned'`);
- buy-box triage properties (candidate statuses);
- founder week, customer outcome, first-deal program (closed, accepted or in-escrow statuses);
- first offer (offer-made statuses);
- convert-lead-to-deal (already had `status != 'deleted'` for properties and active statuses for deals).

## What changed

- **New `server/storage/liveBook.ts`** holds the canonical rule, with real production callers in all 15 files.
  - `liveProperty()` is `ne(properties.status, "deleted")`, the property list's own predicate.
  - `liveDeal()` is `notInArray(deals.status, [...ADMINISTRATIVE_DEAL_STATUSES])`, the deal list's own predicate.
  - `livePropertyAs(alias)` and `liveDealAs(alias)` are the raw-SQL forms. They are built from the same constants. The alias must be lowercase and is emitted with `sql.identifier`, never `sql.raw`. My first version used `sql.raw`, and the `sql-raw` ratchet (31) went red at 32; the baseline was not raised. The search pin now reads the quoted `"d".status`.
- **Every one of the 27 reads now uses `liveBook`.** The subdivider dashboard's `EXISTS` (does this parent have lots?) now also counts only live lots. Before, it had no deletion predicate at all.
- **Imports left unused were removed:** `isNull` in six files, `ne` in convertLeadToDeal, `sql` in entityPortfolio.

## Proof

- **New gate `tests/unit/propertiesAndDealsAreDeletedByStatus.test.ts`** (14 tests).
  - It reads every server source with the TypeScript parser (`tests/helpers/serverPopulation.ts`) and fails on two shapes:
    - any `<properties|deals>.deletedAt` expression, however the table was imported: named, renamed, or through a schema namespace;
    - any `deleted_at` that a template applies to either table, either alias-qualified or bare in a template whose only table it is. Drizzle's `FROM ${properties}` is resolved to the table name.
  - **Population floors:** at least 1,800 server sources (measured 1,822). At least 25 templates naming `properties` (measured 26: 17 raw, 9 Drizzle) and at least 11 naming `deals` (measured 12).
  - **Premise test:** no server code writes either `deleted_at`, through `db.update(<table>).set({ deletedAt })` or raw `UPDATE … SET deleted_at =`.
  - **Pin:** the canonical predicates match the property and deal lists' own predicates, read from `propertyRepo` and `dealRepo`.
  - **Eleven canaries, one per extraction shape the gate relies on:**
    - a builder predicate;
    - a renamed import;
    - a namespace import;
    - a column inside `sql`;
    - aliased raw SQL;
    - bare raw SQL;
    - a template nested inside `${…}`;
    - Drizzle table interpolation;
    - the deals shapes;
    - two negatives: another table's `deleted_at`, and a comment.
  - **On main:** 27 findings, exactly the sites listed above.
- **New `tests/unit/deletedPropertiesAndDealsLeaveEveryRead.realdb.test.ts`** (7 tests, real database).
  - Every row is deleted through `storage.deleteProperty` / `bulkDeleteDeals`, never by writing a status. The setup asserts the premise: each deleted row reads `status = 'deleted'` with `deletedAt = null`.
  - The fixtures include a parent with a deleted lot, a parent whose only lot is deleted, a deleted parent with live lots, matching live and deleted search rows, an org whose only priced deal is deleted, and another org.
  - **Red on main: 7 of 7**, each for the defect. Examples:
    - the rollup returned 3 lots instead of 2;
    - the dashboard reported `parentCount` 2;
    - search returned the deleted property;
    - `hasUnderwrittenDeal` was true;
    - the fraud check returned signals.
- **Mutations: 14 of 14 red.** Each was restored and confirmed with `cmp`.
  - **Reintroducing `deleted_at` at a site (M1–M8, M10):** every one turns the gate red. Every one except M3 also turns the behaviour test red; M3 went red there once the deleted-parent fixture was added.
  - **Dropping a predicate:**
    - M4, the dashboard `EXISTS`: the behaviour test goes red;
    - M9, first value: the behaviour test goes red.
  - **Breaking the canonical predicates in `liveBook`:**
    - M11, `liveProperty` reading `"sold"`: the behaviour test and the pin go red;
    - M12, `liveDeal` reading `["cancelled"]`: the behaviour test and the pin go red.
  - **Gate-only sites:**
    - G1, entity portfolio: the gate goes red;
    - G2, the Pax wholesale deal: the gate goes red.
- **Pinned tests rewritten, not deleted.** Six neighbours built a "deleted" row by WRITING `deleted_at`, which the product never does, so they certified the dead predicate.
  - `firstValue.realdb`, `firstOffer.realdb` and `w5bGrowth.realdb` now delete through `storage.bulkDeleteDeals`.
  - `customerOutcomeAndFirstDeal` now pins `"deals"."status" not in` with `deleted` among the params, and no `deleted_at`.
  - `searchQueryAndFallback` now checks each table by its own rule: leads by `deleted_at`, properties and deals by status.
  - `wholesaleBuyBox.realdb` now builds its soft-deleted prospect as `status = 'deleted'`, the shape `storage.deleteProperty` writes. It is still excluded, now by the candidate-status filter: this is a decoration site, so the fixture proves the truth rather than a live defect. My neighbour run missed this file, because it reaches the triage through the route module and names neither touched file. CI shard 1 caught it on `c82905fa5` (expected 3 ids, got 4). Fixed, it passes 7/7 on a real database.
- **Neighbours:** every test file that names a touched module, plus the carried leaf gate, real database on: 56 files / 882 tests, all green.
- **The canaries use real columns, and their fixture strings escape backticks (`\x60`).** The first neighbour run turned `rawSqlColumnsExist` red: its population includes `tests/`, so it read the canary fixtures as real templates, found two ghost columns, and the unresolved count went 65 > 63. The baseline was not raised. The canaries were rewritten instead, and `rawSqlColumnsExist` plus the gate now pass 24/24.
- **A flake that was a real defect, now its own PR.** `w5bGrowth.realdb` failed 4 tests about one run in two next to its 46 non-realdb neighbours. The printed query showed `realDeal()` rendering `LIKE 'undefined%'`: `sampleFilters` read the sample APN prefix at module load across an import cycle (`sampleSeeder → storage → … → sampleFilters`). It was triggered here because the rewritten w5b deletes through `bulkDeleteDeals`, whose fire-and-forget retraction was still loading modules. The fix is the sibling entry `2026-12-21-sample-markers-are-a-leaf.md`. Its six source files and its gate are carried in this branch **byte-identical** (like `liveBook.ts` in the lot slice), so either PR can land first. With it, w5b plus those neighbours passed 817/817 in five runs out of five.

## Left open (for the desk)

- **The two dead columns.** `properties.deleted_at` / `deleted_by` and `deals.deleted_at` / `deleted_by` exist and are never written. Writing them on delete would need a backfill for rows already deleted, and dropping them is a schema deletion. Both are founder-level; this slice does neither, and the gate's premise test says to revisit if a writer appears.
- **Collateral watch.** It now leaves out a deleted property even when a live note is secured by it. That matches what its author wrote (`deleted_at IS NULL`). Whether a live note's collateral should be watched after its property record is deleted is a product question.
- **Subdivision readers with no deletion predicate at all.** These are a different shape, not caught by this gate:
  - basis allocation (`POST /api/parcels/:id/basis-allocation`) splits the parent's basis across deleted lots too;
  - the pro forma's lot count includes them;
  - the lot-pricing grid prices them.
  
  These are fixed in the sibling entry "a deleted lot leaves the subdivision tools", a separate PR that carries the same `liveBook.ts`.
- **Search: a live deal's deleted property's address.** A live deal whose property was deleted still matches on that property's address (`LEFT JOIN properties`). `deleteProperty` cascades the property's deals to deleted, so this needs a deal re-pointed after the fact. Recorded, not changed.
