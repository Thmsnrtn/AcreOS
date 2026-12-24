## 2026-12-21 — Two reports stop counting an assigned contract as land you bought

### What was wrong

- Portfolio P&L read every closed purchase as land bought at the contract
  price. A wholesaler who assigned an $80,000 contract saw an $80,000 cost and
  a loss of the same size.
- "Your results" on Finance counted the same deal as "1 bought", and could use
  its contract price as the cost of a later sale of that parcel.

### What changed

- Both reports use the rule the deal page uses when a deal closes: a signed
  assignment, with no later double close, means you never took title
  (`dealsAssignedAway` in `server/storage/assignedAway.ts`; the one-deal
  version now calls it, so there is one rule).
- P&L leaves those deals out of purchase cost, deals bought and the return
  estimate. The page says how many there were, and that assignment fees are not
  in its totals.
- "Your results" shows them as "assigned", beside bought and sold. Its note
  says an assignment fee is not in the profit figure.

### Proof

- `assignedIsNotBought.realdb.test.tsx`: the real routes on a real database and
  the real page. Signed, draft, sent, cancelled, a double close before and
  after, and another account's assignment.
- 8 mutations, each putting one old behaviour back. All 8 turned a test red.

`npm run check`: every lint and ratchet step rc 0 on this tree, and the commit hook type-checked it. The full run, `check:tests` included, is CI's

### Left open

- Assignment fees are still not income in either report. They are shown under
  Finance's assignment fees.
- An assigned contract is recognised by its signed assignment. A deal closed as
  a purchase with the assignment kept only on paper still counts as bought.
