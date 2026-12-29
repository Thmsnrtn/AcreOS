## 2026-12-28 — A lot number is on a parcel once, and a lot can be removed where it is listed

**What was wrong.**

- "Add lots" accepted a number the parcel already had, and a double click added every lot twice. Each copy took a share of the parent's cost when the basis was split, and counted as unsold land in the rollup and the pro forma.
- The Subdivision tab had no way to remove a lot. The only way was to find that lot on the Properties page.
- The tab ended with an internal build note shown to customers ("land in SD-7").

**What changed.**

- `POST /api/parcels/:id/lots` refuses the whole request (409, naming the lots) when a number is already on the parcel or appears twice in the request. "Lot 3", "lot #3", "03" and "3" count as the same number; "2-3" and "Block B Lot 3" do not. The parent is locked while it checks, so two requests at once cannot both add.
- Each unsold lot has a Remove button, shown to people whose role may delete properties. It asks first, then uses the existing property delete, which still refuses a lot that secures a live note or has a running lease.
- When costs were already split across the lots, the question says to run the split again.
- The build note is gone.

**Proof.** `lotNumbersDoNotRepeat.realdb.test.ts` posts to the real route on a real database, three requests at once included. `subdivisionLotRemoval.test.tsx` presses the buttons on the real tab. All 14 deliberate breaks were caught. 657 tests in the 43 files near the change pass.

Every lint and ratchet step of `npm run check` passes and the commit hook type-checked it. CI runs the rest.

**Left open.**

- Lots already doubled stay until somebody removes them.
- `PATCH /api/lots/:childId` can still rename a lot to a number that is taken. No page calls it.
- Removing a lot does not redo the cost split by itself.
