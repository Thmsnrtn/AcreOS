## 2026-12-28 — Assignment fees are income in the profit reports, once each

**What was wrong.**

- A wholesaler who assigned a contract for a $10,000 fee saw the fee on Finance and a profit of $0 in the Portfolio P&L. The profit by business line and Pax's finance answer left it out too.
- A wholesaler who also entered the sale to the buyer as a closed deal saw that sale's whole price as profit, with no cost against it.
- The profit by business line counted purchases and sales that were still open, cancelled or deleted, and dated the last 30 days by when a deal was created.

**What changed.**

- One function says what assigning contracts earned (`server/storage/assignmentFees.ts`). Finance, the Portfolio P&L, the profit by business line and Pax all read it. It is Finance's rule: the latest signed assignment, on a closed deal, dated the day the deal closed in the customer's own time zone (the day it was last changed if no closing date is recorded). Sample, cancelled and deleted deals are left out, and another account's records never count.
- No screen records that the fee was paid, so the fee is what the signed assignment says. The P&L page says it can't tell whether the money has arrived, and Pax is told not to say it was received.
- The fee has its own line, "Assignment fees", in the P&L's income statement, and its own field in the profit by business line. It is in revenue and net profit. It is not in cash-on-cash return or IRR, which measure money put into land.
- The same money is not counted twice. An assigned deal's own price is neither a cost nor a sale. If the trade was entered as a purchase and a sale, the other deal is left out as well, and the page says so. A parcel with a purchase and a sale of its own besides the assigned deal still counts both.
- A contract that later became a double close earned the resale, not the fee. Finance counted that fee; it no longer does.
- The profit by business line reads closed deals only, by the day they closed.
- The rule that lists every route reaching a person's records now follows plain functions exported from `server/storage`. It followed only `storage.` methods, so moving this read there made Finance's summary drop off the list.
- The notes walk-through test counts its days from the lender's today. It counted from UTC's, so it failed every US evening.
- Carries the `tar` 8.1.9 security update that has its own pull request, so this one's security check can pass.

**Proof.** `tests/unit/assignmentFeesAreIncome.realdb.test.ts` puts the same trades to all four through the real routes and a real database: 12 cases. `assignedIsNotBought.realdb.test.tsx` draws the page. 22 deliberate breaks each fail a test; two of them needed a stronger case first. 39 neighbouring test files pass. Every lint and ratchet step of `npm run check` passes and the commit hook type-checked it. CI runs the rest.

**Left open.**

- The money-received ledger (`money_events`) has a kind for assignment fees, and no screen writes it. Until one does, no report can say a fee arrived.
- The dashboard's "Assignment fees" tile is a different figure: every signed assignment, on open deals too. Its fee per close uses the fee named when a disposition is recorded, if there is one. The reports use the latest signed assignment, as Finance does.
- "Your results" still counts the second deal of an assigned trade as a sale. With no purchase price on the parcel, it shows no profit figure and asks for one.
- The Portfolio P&L and the profit by business line still count closed sample deals' prices. The fee line does not count sample deals.
- If the same assignment is recorded on both deals of a trade, both fees count, as they already did on Finance.
- The support chat reads the same figures, but its tool's description doesn't name the fee yet.
