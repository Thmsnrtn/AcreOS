## 2026-12-30 — One assignment fee per deal, the latest signed one, everywhere

**What was wrong.**

- A deal whose assignment was signed twice (a first buyer dropped out, or the fee was renegotiated) showed different fees in different places. Finance used the latest signed assignment. Today's "Assignment fees" tile added both together. The tile's fee per close used whichever assignment was named when the sale was recorded, and Pax added every signed fee on the deal.
- The tile also counted the fee on a deal the wholesaler later closed as a double close, which earned the resale instead, and the fees on sample deals.

**What changed.**

- The founder decided on 2026-12-30 that the fee is the one in the deal's latest signed assignment. This replaces the 2026-12-08 rule that took the assignment named on the recorded sale.
- The Today tile now asks the same function as Finance and the profit reports (`server/storage/assignmentFees.ts`): one fee per deal, on open and closed deals. Fee per close averages the closed ones. The separate rule (`feePerClose.ts`) is deleted.
- The tile's average now reads "avg per assigned deal", because that is what it is.
- Pax's answer about a deal's assignments gives the latest signed fee and says which assignment it came from. It still lists every assignment.

**Proof.** `tests/unit/assignmentFeesAreIncome.realdb.test.ts` puts a twice-signed deal, with a sale recorded against the earlier assignment, to the dashboard, Finance, both profit reports and Pax, on a real database; all give the same fee. Seven deliberate breaks of the rule each fail a test. Every lint and ratchet step of `npm run check` passes and the commit hook type-checked it. CI runs the rest.

**Left open.**

- Recording a sale still stores the fee of the assignment the wholesaler named, as the result of that decision. It is no longer used for any total.
- If the fees can't be read, the tile says there are no signed assignments yet, as before.
- If the same assignment is recorded on both deals of a trade, both fees count, as they already did on Finance.
