## 2027-01-01 — Accepting a second bid says which lines still hold the first one's amounts

**What was wrong.** Accepting a contractor's bid doesn't change the amounts committed on a project's lines. That is a separate step. After a change of contractor the lines kept the first contractor's amounts, and nothing said so: the page showed the new bid as accepted beside the old one's figures.

**What changed.**
- While a bid is accepted, the bids section lists each line whose committed amount is another bid's: the amount, whose bid it came from, and what the accepted bid says for it.
- It says how to take over the accepted bid's amounts. Where that bid has no amount for a line, it says to change the line by hand.
- The list goes once the bid is applied or the line is changed. An amount typed by hand that matches no bid isn't listed.

**Proof.** `rehabBudgetAndDays.realdb.test.ts` accepts one bid, then another, through the real routes and follows the list until the bid is applied. `rehabVarianceUi.test.tsx` checks the words on the page. 8 deliberate breaks were each caught by a test. The tests around it: 1071 passed. Every lint and ratchet step of `npm run check` passes and the commit hook type-checked it. CI runs the rest.

**Left open.**
- An amount typed by hand that happens to equal another bid's is listed as that bid's.
- Changing an accepted bid's amounts still leaves the lines as they were until it is applied again, as the edit form says.
