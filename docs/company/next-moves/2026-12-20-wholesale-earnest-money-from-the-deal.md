## 2026-12-20 — Wholesale W-2: earnest money is one click from the deal, and the claim is registered

**What was false.** The `residential_wholesaler` onboarding finish step says: "The Deals door runs your assignment pipeline — contract to buyer blast to assignment fee, with earnest money and state rules a click away." A check of the code on 2026-12-20 found the earnest-money part untrue. Nothing behind the Deals door linked `/earnest-money`. Only the `businessTypeOnly` Wholesale sidebar module (collapsed by default) and a Today card did. The deal page's "earnest money" text was a glossary tooltip. #1456 cured the state-rules half of W-2 and changed no navigation. Registering W-2 as it stood would have certified a false location claim.

**What changed (making the copy true, not rewording it).**
- `client/src/components/deals/AssignmentPanel.tsx`: the panel sits on the deal's Docs tab and shows for wholesaler orgs, or any org with assignment records. Its header now has an **Earnest money** button linking `/earnest-money?dealId=N`. This adds no new nav entry; it lives on the deal, behind the Deals door.
- `client/src/lib/earnest-money-deal.ts`: one href builder and one parser (`dealIdFromSearch`, which accepts positive integers only), so the link and the page cannot disagree.
- `client/src/pages/earnest-money.tsx`: with `?dealId=N` the tracker shows only that deal's deposits and says so ("Showing earnest money for deal #N · Show all deals"). Record EMD opens with the deal pre-filled. With no parameter, or a junk one, nothing changes.
- `scripts/audit-public-claims.ts`: W-2 is registered (anchor "with earnest money and state rules a click away"). Its one source states each location and its scope: buyer blasts are under Outreach and keyed on a property, not started from the deal. The truth-engine run gives 60/60 verified.

**Proof.**
- `wholesaleEarnestMoneyClaimRegistered.test.ts`, 10 tests:
  - the claim verifies against the W-2 source alone;
  - each place is read by a parse: AssignmentPanel inside the deal's documents tab, the link built from `earnestMoneyHrefForDeal(dealId)`, the page filter and pre-fill, the state-rule banner, and the Buyer blasts tab.
- `assignmentPanel.test.tsx` checks that the link renders with `?dealId=5`.
- `earnestMoneyDealFilter.test.tsx` renders the page three ways: filtered to the deal with the banner and the way back, unfiltered, and with a junk parameter.
- Mutations, 6 of 6 red:
  - link without the deal;
  - no link;
  - no filter;
  - loose parse;
  - no pre-fill;
  - silent filter (no banner).
- Neighbour battery: 25 files, 521 passed.

**Next.** The desk decides whether this makes Wholesale (g) W-2 PROVEN. The stale `GET /api/wholesaler-rules/check` line in the header of `server/routes-wholesaler-rules.ts` is corrected too: that route never existed, and the header now names the in-process `checkAssignmentCompliance` and its two callers.
