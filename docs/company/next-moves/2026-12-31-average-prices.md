## 2026-12-31 — Average purchase and sale prices on Analytics

**What was wrong.** Finance > Analytics showed one "Avg Deal Value". It added up purchases and sales together and divided by every deal, including open ones with no price yet: one parcel bought for $20,000 beside nine new deals read as $2,000. "Avg Days to Close" said 0 when nothing had closed.

**What changed.**
- Two figures replace it: the average purchase price and the average sale price, over closed deals with a price recorded.
- A contract assigned to a buyer counts in neither, as on the other Analytics tabs.
- Where nothing has closed, all three averages show "—", and the CSV says "None recorded".

**Proof.** The audit found three older tests that still read the old figure or lacked the new reader; they follow the new averages now, deleted deals still left out. New cases in `analyticsSaysWhatItCounts.realdb.test.ts` (real routes and database: a flip, a purchase with no price, open deals, an assigned contract, an empty account) and in its screen test (page and CSV). Nine deliberate breaks each fail a test. Every lint and ratchet step of `npm run check` passes and the commit hook type-checked it. CI runs the rest.

**Left open.**
- Stacked on the change that makes Analytics count a sale once, whose reader it uses.
- The averages cover every closed deal, not the period picked at the top of the page; "Won Deals" beside them does the same.
- The bar chart of value by stage still adds purchases and sales together.
