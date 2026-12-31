## 2026-12-30 — Blind offers: a real choice of offer, and exit figures that hold up

**What was wrong.**

- With an even number of sales, the "middle" price was the higher of the two middle ones. Two sales at $2,000 and $5,000 an acre priced the exit at the dearer one: $40,400 profit on 10 acres instead of $26,750.
- Pulled county sales kept only the 25 cheapest, so with more than 25 the middle price came out too low. The screen didn't say any had been left out.
- The three offers looked like a choice and couldn't be chosen. The letter and "Record this decision" always used the recommended one, and the record said the other two were not taken.
- The break-even price held percentage costs at the target price's level, so it read too high ($4,350 where $2,802 is right).
- The "Strategic recommendation" set a 7-year return on the purchase price against a 60-day return on every cost, and picked a winner. The flip card said "30-45 days" over a 60-day hold.
- Nothing linked to the page where the owner-finance terms are saved. On that page, clearing the rate stored 0% interest, and the suggested terms looked as if they were in use but couldn't be saved.

**What changed.**

- The middle of an even count is the average of the two middle prices.
- Up to 25 pulled sales are kept: the closest in size to the parcel, or the most recent when its size isn't known. The lowest sale that counts is always one of them, so the offer doesn't move, in the wizard or on the map. The screen says "Showing 25 of 60 sales".
- The three offers are radio buttons, with the recommended one chosen to start with. The exits, the letter and the record follow the choice. The record names its amount, and says a letter changed afterwards isn't in it.
- The break-even price lets holding and resale costs move with the price. A recorded decision keeps the same figure. The public calculator is unchanged.
- Owner financing now takes off the same buying, holding and resale costs as the flip, and both show a return on total cost. The two are set side by side with no winner named, because the periods differ and so does the risk of a buyer who stops paying.
- The flip card states the hold it used.
- The owner-finance card has a "Change these terms" link. It opens a new tab so the sales typed into the wizard aren't lost.
- The terms page says what the wizard uses until something is saved, lets the suggested terms be saved as they are, and refuses an empty or out-of-range box. Its balloon switch now says each payment covers interest only and the whole loan is due at the end, which is what the figures do.

**Proof.** The figures are checked against amounts worked out by hand, through the real calculator, the real county-sales route and the engine that keeps a recorded decision; the wizard and the terms page are read as the customer sees them, with the offer picked by click and by arrow key. Twenty-six deliberate breaks each fail a test. Every lint and ratchet step of `npm run check` passes and the commit hook type-checked it. With main merged in, the 2,661 tests around it pass. CI runs the rest.

**Left open.**

- A balloon note whose payments are worked out over a longer period (say 30 years, due in 10) can't be entered: only a term and a yes or no are stored. It needs one more box on the terms page.
- The letter can't be edited on the screen, only after it is copied or downloaded, so the record can't follow a changed amount.
- ATTOM sends at most 100 sales for a county, so "60 sales" means 60 of what it sent.
- After changing the terms, the wizard needs a new calculation to use them. The card says so.
- The same upper-middle shortcut is in the buyer-pool median budget and the lead response-time median, which nothing calls, and in the ad scorer's own click-rate cutoff, which customers don't see.
