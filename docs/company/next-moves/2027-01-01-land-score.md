## 2027-01-01 — The Land Credit Score says what it measures

**What was wrong.**
- The card on the Properties page read a field a saved score never had, so every scored property showed 300.
- The score page offered a score "personalized" to an investor's strategy. It added 3, 8 or 13 points to any property and said it had re-weighted the factors.
- Six of the score's 29 parts are measured. The rest hold a fixed assumption. The public page named every part as if it were read from government and market data, and sold a 300–850 scale graded A+ to F. With the published weights no property can score below 608 or above 685.
- The printed report listed assumed parts as strengths, such as "Clear Title" with no title search.
- The portfolio tab counted every score a property ever had. It read a good environmental score as high risk. With nothing scored, it showed an average of 300.
- The monthly re-scoring looked for a property status that does not exist, so it never scored anything. Had it run, it would have saved each score twice, the second time on the wrong scale.

**What changed.**
- The card shows the saved score. The card and the page say how many parts were measured for that property, and "Why this score?" names them with their sources.
- The strategy choice and its route are gone.
- The public page, the weights tab and the printed report share one list of measured and assumed parts (`shared/land-score/parts.ts`). The public page states the range scores fall in today.
- Strengths, concerns and advice come from measured parts only. A zoning or road the score has no rule for ("R-1", "asphalt", "Unknown") counts as assumed, as a blank one does. The advice to subdivide is given from 40 acres up.
- The built page that search engines and link previews read describes the score in the same words as the page (`LAND_SCORE_SUMMARY`).
- The portfolio counts each property once, at its latest score, with the risk label its own page shows.
- Once a month, a property that has a score is scored again. One nobody scored, or that was sold or deleted, is left alone.

**Proof.** `landScoreSaysWhatItMeasures.realdb.test.ts` runs the real scorer over every mix of inputs and holds the public list and range to what it does. `landScoreScreens.test.tsx` draws the card and the page. `landScoreBuiltPage.test.ts` runs the build step that writes the page for search engines and reads what it wrote. It replaces `landCreditBadge.test.ts`, which tested copies of the rules written inside the test. 23 deliberate breaks were each caught by a test. The tests around it: 1543 passed. Every lint and ratchet step of `npm run check` passes and the commit hook type-checked it. CI runs the rest.

**Left open.**
- County zoning codes such as "R-1" aren't understood yet, so most real zoning stays assumed.
- The stated range is for the published weights. An account whose weights have been learned from its own deals can score a little outside it.
- How a score is worked out did not change, so scores stay close together until more parts are measured. Leaving assumed parts out would change published scores, which is the founder's decision.
- A property with a price and no tax record gets full marks for property tax.
- The drill-down and backtest routes have no screen.
