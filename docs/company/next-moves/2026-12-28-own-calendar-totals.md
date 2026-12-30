## 2026-12-28 — Commission years, this month's rent and the forecast follow the customer's calendar

**What was wrong.** These figures still started their months and years at UTC
midnight, which is six in the evening in Chicago. A deal closed on the evening of
December 31 was in next year's commission total and statement, did not count toward
this year's tier, and used up next year's split cap. That evening the landlord
page's "collected this month" went to zero and its repairs total started a new year,
and the income forecast skipped a month.

**What changed.**
- Commission year totals, tiers (yearly, quarterly and monthly), the split cap, the
  statement and Pax's commission answer use the year, quarter or month it was where
  the office is. The statement prints the day the deal closed there.
- The landlord page's rent this month and repairs this year start in the landlord's
  own month and year.
- The 12-month income forecast starts with the customer's own next month.
- The notes walk-through test counts its days from the lender's today. It counted from
  UTC's, so it failed every US evening.
- Carries the `tar` 8.1.9 security update that has its own pull request, so this one's security check can pass.

**Proof.** `commissionAndRentPeriods.realdb.test.ts` asks the real routes about an office
in Chicago and one in UTC at 7:30 in the evening of December 31. All 13
deliberate breaks were caught. 134 neighbouring test files ran; one needed its stand-ins updated for the account's time zone, and passes.

Every lint and ratchet step of `npm run check` passes and the commit hook
type-checked it. CI runs the rest.

**Left open.**
- Commissions already recorded keep the rate and split they were given.
- Periodic statements still run on UTC month cycles.
