## 2026-12-21 — Deleted parcels leave the EDDM mailing map, and deleted parcels and deals leave the profile Pax reads

Cloud lane. Unticketed core residue under the desk's approved fallback. It is the same class as #1580 and #1581 (deleted rows in customer-visible reads), found while surveying for the properties-and-deals slice.

## The defect

Properties and deals are deleted by status (`status = 'deleted'`; `storage.deleteProperty` cascades the property's deals). Two reads took every row.

- **EDDM parcel overlay** (`GET /api/outreach/mail/eddm/parcels`, the "EDDM map" tab of `/outreach/mail`). It drew a deleted parcel as a parcel to mail around. The read had no status predicate at all.
- **Context profile** (`contextProfileService`, read by Pax's persona and served at `GET /api/intelligence/context-profile` and its refresh). It counted deleted properties and deals into the signals that choose the investor type and experience level, and into the widget copy "Your N properties at a glance". Its lead count already left deleted leads out.

## The change

- `routes-eddm.ts` parcels: `liveProperty()`.
- `contextProfile.ts`: the property count uses `liveProperty()`, the deal count `liveDeal()`.
- **Stacked on #1585**, which adds `server/storage/liveBook.ts`. Carrying the file byte-identical would leave the two raw-SQL forms unused here, which the reachability ratchet refuses. The PR targets #1585's branch; retarget it to `main` once #1585 lands.

## Proof

- **New test** `tests/unit/deletedParcelsLeaveTheMailingMapAndProfile.realdb.test.ts`, on a real database, 4 tests. The 8 deleted parcels are deleted through `storage.deleteProperty`, which also cascades the 6 deals on them, and a premise check asserts `status = 'deleted'` with `deleted_at` still null.
  - With the fix: 4/4 green.
  - With the two server files reverted (on #1585's head): 2 red, 2 green. The EDDM overlay returned all 12 parcels where 4 are live. The profile for an org whose live book is 4 parcels and no deals read `portfolio_builder` where it should read `new_investor`. The 2 controls (another org's parcel never shows; a fully live org reads `fix_and_flip` / `intermediate`) are green either way, as they should be.
- **Mutations, 4/4 red:**
  - M1, EDDM drops the live predicate: the overlay test goes red;
  - M2, EDDM filters `deleted_at IS NULL` instead (the never-written column): red;
  - M3, the profile's property count takes every row: the profile test goes red;
  - M4, the profile's deal count takes every row: red.
- **Neighbours:** every unit test that mentions EDDM, the context profile, the Pax persona or `liveBook`, real database on: 21 files / 246 tests, all green. (This is wider than naming the touched files, because #1585's first CI run caught a test my file-name neighbour list missed.)

## Left open

- **Sample data in the profile counts.** The profile counts the sample book, leads included, as the customer's own activity. DEFECT-0137's rule says a measure of what the customer did excludes it. That is a wider change to what the profile means, so it is not made here.
- **Failed reads read as zero.** Each profile count is wrapped in `catch (_) {}`, so a failed read silently reads as zero and can change the inferred investor type. Not changed here.
- **`gatherCountyContext` and `gatherPortfolioContext`** (`paxEnhancements.ts`) count deleted rows too, but have no callers. They were left alone.
