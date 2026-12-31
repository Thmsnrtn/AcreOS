## 2026-12-31 — Locking lot prices asks first, and an earlier plan drawing is kept

**What was wrong.** Found by reading the code. "Lock grid" on the lot pricing page wrote a new list price on every lot: sold lots, lots under contract, and $0 on a lot with no acres. It never said which prices it replaced. Preview and Lock used the rules as last saved, not the ones on the screen. The corner, frontage, water, cul-de-sac, view and wooded premiums read facts no screen recorded, so they never applied. Saving a plan wrote over its earlier drawing while the screen said earlier plans stay intact. Re-allocate basis opened with blank boxes and sent each blank as 0. A permit gate had no place for its expected date, and the Permits page said every gate was on time.

**What changed.**

- One rule, `planLotPrices` in `shared/subdivision/lotPricing.ts`, says what locking would do to each lot. Preview and lock both use it. Only a lot marked owned or listed, with acres and no accepted sale, takes a price. The rest are named with the reason.
- The server refuses to replace a price the person did not confirm at its old and new figure, and then writes nothing. It holds the lots while it checks, so a sale made meanwhile is seen. The page shows the old and new prices first and says afterwards what really changed.
- Preview and Lock save unsaved changes first and stop if the save fails.
- "Lot details" on the lot pricing page records what each lot has, in `dueDiligenceData.pricingFacts`. The database merges that column in the same write, here and in `updateProperty`, so two people saving at once keep both. A rule no lot has the fact for says so.
- A plan's earlier drawing is kept as its own row in `subdivision_plans`, with status `superseded` and its plan's id in the drawing. No new column. Nobody can choose that status, and an earlier drawing can't be changed or approved. Every read that means "plans" uses `livePlan()`. The tab lists the earlier versions and opens one to look at.
- Re-allocate basis opens with the saved method and figures. A blank figure is refused by the page and the server, and the lot is named.
- Each permit gate has a form for its dates, fee, contact and notes. The Permits page counts submitted gates with no expected date and no longer calls them on time.
- A plan's acres and road length are measured from the drawing, or say "not measured". The fixed price per acre is typed in dollars. The page says when the base is the purchase price. "% recovered" uses the lots' share of the cost. Made-up names and "ships next" are gone from these screens.
- The pro forma counts a lot the lock left alone at its own price, and names a lot that has none.
- A read-only member sees these screens without the buttons. The server already refused them.

**Proof.** New tests drive the real routes on a real database and the real pages. Twenty-seven deliberate breaks, most of them made in batches with a different test for each, were all caught. The tests around it: 1819 passed. Every lint and ratchet step of `npm run check` passes and the commit hook type-checked it. CI runs the rest.

**Left open.**

- An earlier drawing can be opened but not put back with one button. Drawings replaced before this change are gone.
- The Today card and the map strip still show the recovered share against the whole parcel's cost, and say so.
- A team member limited to their assigned leads can still reach any parcel's plans, prices and costs by its number, as on the neighbouring routes.
- Not looked at in a real browser.
