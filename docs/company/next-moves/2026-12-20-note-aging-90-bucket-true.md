## 2026-12-20 — Note aging: the "90+ days" bucket means past 90 again (cloud lane)

**What was wrong.** The aging report behind `/api/finance/delinquency` had four late buckets in name but three in fact. `days90Plus` held every note more than 60 days late, and the portfolio page labelled it "90+ Days" in both the chart and the badge. So a borrower 61 days late was shown to the customer as 90+ days late. The customer changelog also promises "30, 60, or 90+ days past due". Both books did it: the seller-finance aging in `shared/notes/noteBookReports.ts` `agingReport` (rulings 5 and 6, #1548/#1552), and the acquired book's `acquiredDelinquency` in `server/services/finance/acquiredBook.ts`.

**What changed.**
- New `days90` bucket for 61–90 days in both books. `days90Plus` is now strictly more than 90.
- The route serves `days90` at the top level and under `byBook.sellerFinance`. The acquired book serves it under `byBook.acquired`.
- The portfolio chart and badges gain a "90 Days" row. The client treats `days90` as optional, so a response cached before the deploy still renders.
- The late population (`late` / `delinquent`) is unchanged in membership: it is just partitioned four ways. Delinquency rate, at-risk amount and late count are therefore identical before and after.

**Proof.**
- `noteRuleEverywhere`: the matrix gained −91d and −120d rows. Each late bucket's bounds are asserted (the old `days90Plus > 60` pin is kept in its strict form, `> 90`), every late bucket is asserted non-empty, and the four buckets together equal classifyNote's late set.
- `acquiredBookCrossBook`: a 76-day note, plus the edges pinned: 60 → days60, 61 and 90 → days90, 91 → days90Plus.
- `noteWidgetsReadTheWholeBook.realdb`: the route's six buckets equal `agingReport`'s, key for key, over the same real book, at the top level and under `byBook.sellerFinance`.
- 7/7 product mutations went RED: each book with no 61–90 branch, each book's 90 edge moved, each book's late population dropping days90, and the route dropping the key.

**Not done.**
- No render test of the portfolio badge row. The client change is type-checked only.
- The remaining `active`-only note populations listed in #1548's hand-off are untouched.
