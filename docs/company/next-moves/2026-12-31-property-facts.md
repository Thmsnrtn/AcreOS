## 2026-12-31 — Property facts follow the pin, and an unanswered source says so

**What was wrong.**

- Moving a property's pin left the old point's flood zone, wetlands and risk on file. A new lookup started, and its answers were thrown away.
- Every refresh replaced the whole record. One source being down for a minute wiped the reading it had given the day before.
- A save that failed was answered as a success, and a refresh where half the sources were silent said "Property enriched successfully".
- The investment, development and overall scores were worked out from distances to highways, hospitals and water that no lookup had found. They showed as 50, 58 or 63 all the same.
- "Near BLM Land: No" came from a field nothing filled. "Yes (100%)" wetlands came from asking about one point. "Air Violations" was a count of permits.
- The flood and hazard filters read the diligence notes instead of the lookup. A property with any notes was never filtered, and neither was a lead that had been looked up. The property page's own high-risk warning read the same wrong place and could never show.
- Pax was told a median income field that doesn't exist, so the figure never reached it.

**What changed.**

- Moving the pin clears the old readings and fills in the new ones. A lookup that finishes after the pin moved again isn't saved.
- A silent source keeps its earlier reading at the same place, with the day it was read. When nobody answers, nothing on file changes.
- A failed save is reported as a failure. The refresh message names the sources that didn't answer.
- The made-up scores are gone, with the infrastructure, water and storm lookups behind them. The hazard risk score stays, because it comes from published ratings.
- Public land and highways say yes, no or "Not checked". Wetlands says "at the pin". EPA counts are called permits, with a line saying a permit isn't a violation.
- The filters and the warning read the lookup. "Near Infrastructure" and "Minimum Investment Score" are gone, and a saved copy of them no longer counts as on.
- Pax gets one description of the open property, with the income and only what is on file.

**Proof.** `propertyReadingsFollowThePin.realdb.test.ts` runs the real save and the real edit route. `propertyFactsSayWhatWasAsked.test.tsx` renders the cards, the filter panel and the warning, and reads what Pax is told. `dataSourceBrokerTypedPayloads.test.ts` covers a service that refuses with a 200. 18 deliberate breaks, all caught (one only after a check was added for it). The tests around it: 3548 passed. Every lint and ratchet step of `npm run check` passes and the commit hook type-checked it. CI runs the rest.

**Left open.**

- The live public-land, highway and EPA services were not reached from here. The first lookup on staging is worth reading.
- Moving the pin doesn't clear the parcel outline or the county's parcel record.
- A property saved before this keeps its old record until it is looked up again. The screens no longer show its made-up parts.
