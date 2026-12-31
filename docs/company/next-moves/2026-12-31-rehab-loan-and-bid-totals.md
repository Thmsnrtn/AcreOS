## 2026-12-31 — A rehab's loan can be recorded, and a bid is saved at the contractor's total

**What was wrong.** The Draws section of a rehab said "Set lender loan amount on the rehab first", and no screen could set it, so draws and daily interest stayed empty for good. Underneath, clearing a draw's date or inspector was refused, a refused edit stayed on screen as if it had saved, and a funded date did not make the draw count as funded. On the Bids side, an estimate that states $58,420 but whose recognised categories add up to $53,500 was saved and compared at $53,500. The page only warned when the gap was over 10%, so that bid could look cheapest when it wasn't.

**What changed.**
- "Add loan details" on the Draws section records the lender, loan amount and yearly rate. A box left blank is saved as not recorded, never $0. With no loan amount, Remaining shows a dash instead of a negative number.
- A funded date marks the draw funded, so it counts in Funded and Daily interest. Clearing the date takes the draw back to inspected, requested or planned, whichever is the furthest step with a date. Moving the status off funded clears the date. The page says when it moved one of these. A funded date that hasn't come yet is refused.
- Draw dates and the inspector can be cleared, and draw amounts can be corrected. A failed edit says why and puts the saved value back. A lender whose schedule isn't 25/50/25 can be matched with "Add a draw". If the draws don't add up to the loan, the page says so.
- The contractor's total sits beside the sum of the categories and can be typed or corrected. Any gap shows as "Other / unallocated", down to the cent, and the bid is saved at the contractor's total. With no stated total the sum is used, and the page says so. A stated total below the sum asks the customer which one to save.
- The comparison has an "Other / unallocated" row and lists which bids have no amount for a category another bid prices. Applying an accepted bid says what part of it won't be committed.
- An estimate too long to read whole says how much was read. Amounts the reader couldn't place are named instead of dropped. An uploaded PDF's first lines are no longer put in the text box, where "Extract from text" would have read only those.
- A bid that fails to save or be accepted gives the reason. Bids or draws that fail to load say so, instead of "No bids yet" or nothing.

**Proof.** The draw rules run against a real database through the real routes, and both sections are rendered and used in tests: 41 tests in four files. All 32 deliberate breaks were caught, 31 by those tests and one by the organization lint. Every lint and ratchet step of `npm run check` passes and the commit hook type-checked it. CI runs the rest.

**Left open.**
- Clearing the loan needed one line in `server/routes-rehabs.ts`: the route turned a blank amount into $0.
- Rates are kept to two decimals, so 11.125% can't be entered; the box says so. Keeping a third needs a column change.
- Daily interest uses a 365-day year. Some private lenders use 360, and the page doesn't ask.
- A draw can't be deleted on screen, though the server can do it. Marking it rejected takes it out of the check against the loan.
- Only new bids are saved this way. A bid saved earlier at the sum of its categories has no record of the contractor's total, so it can't be corrected automatically.
