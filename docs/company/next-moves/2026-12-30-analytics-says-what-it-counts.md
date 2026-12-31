## 2026-12-30 — Analytics says what it counts

**What was wrong.** On Finance > Analytics, four tabs added up the price of every closed deal and called it revenue. Land bought for $10,000 and sold for $30,000 read as $40,000 on Team and Retention, and as $80,000 on Attribution, which counted a lead's money again for each close event. Overview called $9,000 "current MRR" on $2,400 a month of note payments and projected three months from it. Its conversion rate divided one group of leads by another, so it could pass 100%. Cohorts said nothing had ever closed.

**What changed.**
- One reader, `server/storage/closedSales.ts`, gives every tab its closed deals. A sale is a closed sale deal at what the buyer paid, counted once. Contracts assigned to a buyer are left out, and so are deleted deals, properties and leads. A sale with no price recorded says "Not recorded" and is counted as left out, never $0.
- Attribution goes by the lead the land was bought from, with that lead's campaign and source. Its cost, ROI, average days and touch-number figures are gone: the cost was a guess, and nothing recorded the other two. Today's closings are in the range now.
- Retention shows sales and closed leads for the same group of leads. Team shows sales, with a line for sales that have no team member. Both say what a sale is.
- Overview says "Note payments received", for the range and for the last 30 days, on the customer's own calendar. "Current MRR", the projection and "Average deal size" are gone from the page and the CSV. The close rate is now the share of the leads added in the period that have a closed deal. Customers who bought notes are told those are on their own page.
- Cohorts counts real closed deals, days to close from the recorded purchase date, and the county on the lead.

**Proof.** `analyticsSaysWhatItCounts.realdb.test.ts` runs the real routes on a real database, and `analyticsSaysWhatItCounts.screen.test.tsx` draws all five tabs and reads the CSV. Twenty-five deliberate breaks: 24 caught, and the other showed a check that did nothing, now removed. Every lint and ratchet step of `npm run check` passes and the commit hook type-checked it. CI runs the rest.

**Left open.**
- "Avg Deal Value" and the pipeline values on Overview still mix purchases and sales, and count a deal with no price as $0.
- The assigned contracts come from `readAssignmentFees`, which another build is changing.
- Sample records are still counted on these tabs, and buyer leads are in the lead counts.
- A lot sold without a sale deal is not in Sales.
- `GET /api/pipeline/attribution` always answers no deals and no revenue. No page calls it.
