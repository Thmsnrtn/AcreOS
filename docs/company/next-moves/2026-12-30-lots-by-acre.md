## 2026-12-30 — A lot costs its share of the acres, and the land you keep costs its own

**What was wrong.**

- When only part of a parcel had been split into lots, the parcel's whole cost landed on those lots. 100 acres bought for $200,000 with ten 6-acre lots showed $20,000 a lot and nothing on the 40 acres kept.
- So the profit on each sold lot read too low, and the breakeven and cost per acre read too high.

**What changed.**

- The cost now follows the acres (founder decision 2026-12-30). The same parcel shows $12,000 a lot and $80,000 on the land kept. One function, `splitParcelCost`, owns the split. The Subdivision tab, the cost table, the project estimate, Finance and a sold lot's profit all read it.
- Each cost says how it was made, such as "6 of 100 acres". The land not in a lot has its own tile and row. The cents always add up to the parcel's cost.
- A purchase price typed on a lot is used as it is. The rest of the cost is split over the acres that are left.
- A sold lot keeps the cost it sold with, whichever of the six ways it was marked sold, a sale deal that closes included, even if the parcel's price changes or the cost is split again. Before, splitting again replaced it.
- Adding, removing or deleting a lot changes the split at once. Nobody has to run it again. A lot added after a split by road feet, value or typed shares is the exception: it is named as having no share until the cost is split again.
- Road feet, value and typed shares still work. They now divide the lots' part, and the land kept always goes by acres.
- Missing acres are named, and any figure that needs them is left blank. Lots that add up to more acres than the parcel share its whole cost, with a note.

**Proof.**

- `lotsCostByAcre.realdb.test.ts` runs the example through the real routes on a real database, with missing acres, typed costs, added and deleted lots, and all six ways of marking a lot sold. `basisAllocation.test.ts` checks rounding and adds up the cents over 400 made-up parcels.
- 27 deliberate breaks of the rule: 26 were caught. The other removed one of two checks that keep organizations apart, and the second check still held.
- 24 test files that touch lots, 329 tests, pass.
- Every lint and ratchet step of `npm run check` passes and the commit hook type-checked it. CI runs the rest.

**Left open.**

- An accountant should confirm this way of splitting before anyone uses it on a tax return. The screen says so.
- Nothing recorded tells roads and easements apart from land kept for later. A parcel that is all lots and roads therefore still shows the road acres, with their cost, as "Land not in a lot".
- Only the purchase price is split, as before. Roads, survey and legal costs are not in it.
- Lots sold before today keep the higher cost their sale was shown with, so less is left for the others. Typing a purchase price on such a lot corrects it.
- The tax and sale-timing tools treat any property with no purchase price as costing $0. That includes a lot, so they can overstate its gain. This was already so and is not changed here.
