## 2026-12-21 — Seller intent's hot leads are the org's, and its tiles count what the predictor writes

Cloud lane. A defect found while surveying DEFECT-0171's client population. It is outside that defect but on the same page family: a figure presented as the whole book that is not.

**The defects.** `/seller-intent` (Land, deal sourcing) is reachable at launch. It had four.

1. **Hot leads came from one lead.** `GET /api/seller-intent/hot-leads` called `getLeadPredictions(orgId, minScore)`, a per-lead reader. `minScore` (default 60) was read as a lead id, so every org saw lead #60's prediction history as its "hot leads": usually nothing, sometimes another lead's rows.
2. **Two tiles always read 0.** The "Hot leads" and "Warm leads" tiles counted `intentLevel === "hot"` and `"warm"` in that list. The predictor writes `very_high / high / moderate / low / very_low`.
3. **Two tiles counted the list.** "Total tracked" was the list's length, and "Avg intent score" averaged the list. Neither described the leads analysed.
4. **Every card was wrong.** Every card fell back to "Cool", because the level map was keyed hot/warm/cool/cold. The card also read `urgencyScore`, `offerRange` and boolean `has…` signals. The predictor stores none of those, so no card ever showed an urgency score, an offer range or a signal.

## What changed

- **`sellerIntentPredictorService.getHotLeads(orgId, minScore)`** reads each live lead's latest prediction (`distinct on (lead_id)`, newest first). It is joined to the org's not-deleted leads.
  - In SQL it counts the leads analysed, the very-high and high leads, the mean latest score and how many reach `minScore`.
  - It returns the highest of those, at most `HOT_LEADS_LIST_CAP` (100), as `{ minScore, trackedLeads, veryHigh, high, averageScore, aboveMinScore, predictions }`.
- **The route** validates `minScore` (0–100, else 400) and returns that book.
- **`client/src/pages/seller-intent.tsx`**:
  - The tiles print the server's counts: "Very high intent", "High intent", "Leads analyzed", "Avg intent score".
  - The card list says "The N highest of M leads scoring 60 or more" when it is capped.
  - When leads have been analysed but none reach the threshold, the page says so instead of "No seller intent data yet".
  - Cards are labelled with the predictor's five levels. They show the urgency score from `signals.urgency`, up to four recorded indicator strings, and `suggestedOfferRange`.

## Proof

- **New `tests/unit/sellerIntentHotLeadsReadTheBook.realdb.test.ts`** (5 tests, real database). The book is seeded so each rule has a row that breaks it:
  - a lead re-analysed down from very_high, and one re-analysed up;
  - a row exactly on 60;
  - an unanalysed lead;
  - a deleted lead's 99;
  - another org's 97;
  - a 102-lead org for the cap.

  It also checks that the tiles hold still when `minScore` moves, the 400s, and an empty org.
- **New `tests/unit/sellerIntentPageReadsTheBook.test.tsx`** (4 tests). It renders the real page against figures no list could produce (3,187 analysed, 412 very high) and reads the cards themselves for their level, signals and range. It also covers the none-reach-the-threshold state and the empty state.
- **Red on main:** 9 of 9.
- **Mutations: 16 of 16 red.** Each file was restored and confirmed with `cmp`.
  - Server:
    - the old route;
    - the deleted-lead predicate dropped;
    - latest-per-lead dropped;
    - the org predicate dropped;
    - the count floor exclusive;
    - the list floor exclusive;
    - the cap dropped;
    - ascending order;
    - validation off.
  - Client:
    - a tile tallying the cards;
    - the level key back to `hot`;
    - "Leads analyzed" as the list length;
    - the old offer-range field;
    - no indicators;
    - no none-reach-the-threshold state;
    - no capped-list scope line.
  - The level-key mutation first stayed green, because the tiles also say "Very high". The card assertion now reads the cards.
- **Rewritten pin.** `failedIsNotEmptyDeferredPages.test.tsx`'s Seller intent empty fixture now uses the new response shape. It still asserts the same empty and failed states.
- **Neighbours.** Every test that mentions seller intent, plus `purposeLedgerCensus` and `repoSweepsDeclareTheirBudget`: 15 files / 213 tests.

## Left open

- **`GET /api/seller-intent/:leadId` runs a fresh prediction**, which inserts a row and an agent event, every time the page shows a lead's analysis. The page's "view" query and its "Analyze" button therefore both write. A read should return the latest stored prediction. That is a separate slice and needs the "Analyze" path kept as the only writer.
- **The route still uses `Request` and `req.organization`** where CLAUDE.md asks for `AuthenticatedRequest`. That is file-wide, not changed here.
