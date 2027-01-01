## 2027-01-01 — One rehab budget, and holding days that start and stop

**What was wrong.**
- A rehab project could show three budgets. Line items added up to $60,000 on its own page, while the Active rehabs list, the Today card, the project's margin and the flip analyzer used a total typed when the project was created, and no screen could change that total.
- Nothing set a project's start date, so the holding cost stayed blank. Where a date was there, the days kept counting after the house sold.
- On January 1 every contractor's "Paid in" went to $0 and last year's totals could not be seen.
- The Today card counted and added only the five latest projects. With no active project it hid the contractor and draw counts too.
- A bid could not be corrected or removed, the board showed empty columns when the projects failed to load, and the closing-cost page kept showing its old result beside new entries.

**What changed.**
- One rule for the budget (`shared/rehab/budget.ts`): the line items once any is priced, else the typed total, else none. The list, the board, the project page, the Today card, the flip analyzer and Pax use it, and the screens say which figure it is. With no budget there is no variance and no percent.
- The project page has a card for the typed total, the monthly holding cost and the start date.
- The first move out of planning fills in a blank start date with the account's own day. Going straight from planning to closed does not, because that day is not when work began.
- The days stop at the recorded closing date of the sale, or else the day the project was moved to closed (`shared/rehab/holdingClock.ts`, also used by Pax). A closed project with neither says the end isn't known.
- Contractors has a year picker. A past year shows recorded totals only, with no word on whether a form is owed.
- The Today card counts and adds every active project, lists the latest five, and keeps the contractor and draw counts when nothing is active.
- Recording or changing a bid checks its project and contractor first. A bid can be changed and removed. Removing asks first. An accepted bid whose amounts are committed on the line items is refused, with the amounts named; once it can go, the other bids open up again.
- The board shows the load error, and the closing-cost page says its figures are out of date once an entry changes.

**Proof.** The tests around rehabs, flips, contractors, bids and closing costs: 467 passed, 43 of them new. One older test expected the typed total over priced lines and now expects the lines. 31 deliberate breaks were each caught by a test. The tests around it: 1727 passed. Every lint and ratchet step of `npm run check` passes and the commit hook type-checked it. CI runs the rest.

**Left open.**
- A project already past planning with no start date stays blank until someone types it on the project page.
- Nothing links a bid to the line items it was applied to. "In use" means a line's committed amount equals the bid's amount for that category.
- There is no way to take back an accept without removing the bid.
- The 1099-NEC preview is still withheld.
