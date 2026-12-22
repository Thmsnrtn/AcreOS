## 2026-12-21 — The night-cap snapshot invents no monthly expenses

Cloud lane. I found this while surveying deal readers for the soft-delete class; the deal-analytics and recent-items entries of the same date are the first two items. It is a fabrication defect, which is why it gets its own slice.

**The defect.** `GET /api/night-cap/snapshot` (`server/routes-night-cap.ts`) computed a "freedom meter" against `const monthlyExpenses = 5000`, under a TODO saying no expenses column exists. No customer ever entered that number. From it, every org was served:

- `monthlyExpenses: 5000`;
- `freedomPercent`, active note income ÷ 5000;
- `distanceToFreedom`, 5000 − income;
- and, when the income fell between $4,500 and $5,000, the suggestion "Close one more note — you're $X from your freedom number".

The test org with $4,800 a month of notes was told "you're $200 from your freedom number". The same route's stage counts (`pipelineHeat`) grouped every deal row by status, so deleted deals got a "deleted" stage and counted in `totalDeals`.

No client renders this endpoint today: the `/night-cap` page was removed (Lens 4 Fix 4) and the endpoint was kept "for any Today-page consumer", but none exists. It is still mounted and answers any signed-in customer, so the invented figures were one client call away from a screen.

## What changed

- **`server/routes-night-cap.ts`.**
  - The meter still states the real active note income and note count. `monthlyExpenses`, `freedomPercent` and `distanceToFreedom` are `null`, because nothing gives them a basis.
  - The suggestion rule that measured the invented gap is removed. A comment records why, so it is not reinstated before a real freedom number exists.
  - The stage counts read the deals list's rule, `notInArray(deals.status, [...ADMINISTRATIVE_DEAL_STATUSES])`.

## Proof

- **New `tests/unit/nightCapInventsNoExpenses.realdb.test.ts`** (6 tests, real database). It mounts the real router.
  - **Setup.** The book org holds two active notes ($3,000 and $1,800 a month), one lead scored today, and deals: 2 negotiating, 1 in escrow and 3 deleted. Another org holds one $999 note.
  - Income is 4,800 across 2 notes, from this org only.
  - Expenses, percentage and distance are null.
  - No number anywhere in the response is 5000, 96 or 200, so the constant cannot come back under another field.
  - The suggestion never mentions a freedom number, and with these facts it is the mail-campaign default.
  - The stages are `{ negotiating: 2, in_escrow: 1 }`, totalling 3.
  - The other org reads only its own note and no deals.
- **Red on main:** 4 of 6. The two greens are the income figures and the one-org check, which were already right. On main, the suggestion read "Close one more note — you're $200 from your freedom number".
- **Mutations: 6 of 6 red.** The file was restored and confirmed with `cmp` each time.
  - the 5000 constant back;
  - the percentage against 5000;
  - the distance against 5000;
  - the freedom-number suggestion back;
  - the stage query unfiltered;
  - the stage query without its org predicate.
- **Neighbours: 7 files, 125 tests pass,** run on the real database. They cover the new test, `serverEmittedLinksResolve`, `routeManifest`, `monolithSplitPreservesPopulation`, `purposeLedgerCensus`, `orgScopedFetchCoverage` and `rawSqlColumnsExist`.

## Left open (for the desk)

- **Retire or repair?** With no consumer, the endpoint could be retired outright. That is a product call, not mine; this slice only makes what it says true.
- **`campaignPulse.responsesToday` is not today's responses.** It sums the lifetime `responses_count` of every campaign whose row was updated today. Recorded, not fixed.
- **"Tomorrow's one thing" rule 2 never fires.** It reads `pipeline.new` / `pipeline.prospect`, which are lead statuses, from a map of deal statuses.
- **The day boundary is the server's local midnight,** not the org's time zone.
- **The rotating quotes include factual claims,** such as "Raw land is the one asset that has never gone to zero in the history of the United States". If the endpoint is kept, they belong under the public-claims discipline.
