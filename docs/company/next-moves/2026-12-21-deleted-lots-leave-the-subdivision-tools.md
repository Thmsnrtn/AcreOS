## 2026-12-21 — A deleted lot leaves the subdivision tools: no basis share, no pro-forma count or proceeds, no price, no sale

Cloud lane. Unticketed core residue (the Land vertical), under the desk's approved fallback. This is the next slice of the soft-delete survey. The sibling entry "properties and deals are deleted by status" fixed the reads that trusted a `deleted_at` nothing writes. These reads had no deletion predicate at all.

## The defect

Deleting a parcel sets `status = 'deleted'` (`storage.deleteProperty`). The Land door's subdivision tools read a parent's lots by `parent_parcel_id` alone, so a deleted lot was still one of the project's lots:

- **Basis allocation** (`POST /api/parcels/:id/basis-allocation`, `server/routes-lot-basis.ts`) gave the deleted lot a share of the parent's cost basis. Every live lot carried too little basis, and so would report too much gain when sold. That is a tax-time number.
- **The pro forma** (`GET /api/parcels/:id/pro-forma`) counted the deleted lot. It also summed the lot's locked asking price into gross proceeds.
- **The pricing grid** (`server/routes-lot-pricing.ts` `loadChildFacts`, which feeds both the preview and the lock) priced the deleted lot. The lock writes asking prices onto the lots.
- **Recording a sale** (`POST /api/lots/:childId/realize-cogs`) on a deleted lot that already had an allocation set its status to `"sold"`. That brought a deleted parcel back into the book, and recorded COGS against it.

## What changed

- **The three lot reads** carry the properties list's rule through the canonical `liveProperty()`.
- **The pro forma** reads the live lots once. It counts them, and keeps only their rows of the locked grid. A lot deleted after the lock brings in no proceeds.
- **`realize-cogs`** answers 404 "Lot" for a lot that is deleted, or not this org's, before it writes anything.
- **Stacked on #1585.** This slice uses `liveProperty()` from `server/storage/liveBook.ts`, which #1585 adds. Carrying the file byte-identical was tried first. It failed the reachability ratchet (382 → 385): this slice leaves three of liveBook's exports unused, and #1585 is the PR that calls them. So this branch is based on #1585's head `c82905fa5`, and its PR targets that branch. Retarget to `main` once #1585 lands.

## Proof

- **New `tests/unit/deletedLotsLeaveTheSubdivisionTools.realdb.test.ts`** (6 tests, real database). It drives the real basis and pricing routes, and every lot is deleted through `storage.deleteProperty`.
  - **Fixtures:**
    - A $90,000 parent with three one-acre lots. Lot 3 is deleted after a grid of $1,000, $2,000 and $4,000 was locked.
    - A second parent whose basis was allocated before one of its two lots was deleted.
    - Another org.
  - **Allocation** splits the $90,000 across the live lots only: $45,000 each, where main gave $30,000 to each of three.
  - **The pro forma** counts 2 lots and $3,000 of proceeds.
  - **The pricing preview** prices the two live lots.
  - **A sale on the deleted lot** is refused with 404. The lot stays deleted and its allocation stays unrealized.
  - **Control:** a sale on the live lot is still recorded (COGS $10,000, status sold).
  - **Control:** another org's parent reads 404.
- **Red on main: 4 of 4** defect tests. The two controls are green on main and after the fix.
  - Allocation went to three lots.
  - The pro forma counted 3.
  - The preview priced three.
  - The sale on the deleted lot answered 200.
- **Mutations: 6 of 6 red,** each restored and confirmed with `cmp`:
  - dropping the predicate from the allocation read;
  - dropping it from the pro-forma lot read;
  - keeping deleted rows of the locked grid;
  - dropping it from the pricing facts;
  - removing the `realize-cogs` guard;
  - pointing `liveProperty()` at the wrong status. This one turned all four defect tests red.

- **Pinned drill rewritten to the new truth.** `subdividerSupportDrills.test.ts` drill 1 sells a lot through a stubbed database that had no lot row, so the new live-lot read answered 404. The fixture now supplies the lot, the route reads it before booking the sale, and a new drill case pins a lot that is not live: 404, and nothing written or withdrawn.
- **Neighbours:** every test file under `tests/` that names the lot routes, lot basis or pricing, or `liveBook` was run on the real database. The drill above was the only red, and it is now 14/14. The final run, on #1585's `liveBook`, passed 16 test files / 380 tests.

## Left open (for the desk)

- **`GET /api/lots/economics-summary`** (the Finance door's subdivider hero) and `GET /basis-allocation` still read allocation rows written before a lot was deleted. The remedy in the product is to re-run the allocation, which now excludes the lot. Whether the summary should hide an unrealized allocation on a deleted lot is a product question. A realized one is a recorded sale and stays.
- **A deleted parent** still answers the allocation, pro-forma and pricing routes, which read it by id. The rollup in the sibling PR also reads the parent by id. Not changed.
