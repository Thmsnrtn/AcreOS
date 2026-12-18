## 2026-12-18 — Founder MRR is never borrower note payments (digest, /pulse, /mrr; gate)

- **Why.** The `payments` table holds borrower note payments: money a customer's borrowers paid the customer, in numeric dollars. Several founder surfaces summed it and showed the result as AcreOS "MRR", "ARR" or "Revenue", and read its dollars as cents:
  - the weekly founder digest ("Est. MRR", "Est. ARR", "Rev WoW", and the revenue-decline anomaly);
  - `GET /api/founder/intelligence/pulse` (`revenue.estimatedMrrCents` was last-30-day note payments);
  - `GET /api/founder/intelligence/mrr`, mounted on `/founder/customers/health` through `MRRTrajectory`. It plotted monthly note payments as MRR, ran a linear-regression "forecast" on them and attached an invented confidence (`0.9 - i*0.15`);
  - the Ledger agent's `revenue30dCents` and the strategic-proposal prompt's "Payments (7d): N charges". A model read both as AcreOS revenue.
- **What changed.**
  - New pure module `server/services/finance/mrrTrajectory.ts`: `LIST_PRICE_MRR_LABEL`, `mrrChangePct`, `trailingMonthKeys`, `monthBounds` and `monthlyMrrFromSnapshots`. Each month takes its newest `mrr_snapshots` row; a month with no snapshot is null ("not measured"), never 0.
  - The digest reads MRR from `liveMrrDetail()` and its week-over-week change from the newest snapshot older than 6 days, through `mrrChangePct`. Every tile carries the list-price label. Anything unread shows "not measured", and the decline anomaly fires only when both weeks were measured.
  - `/pulse` → `revenue: { basis, label, listPriceMrrCents, listPriceArrCents }` from `liveMrrDetail()`. It returns null when that cannot be read. A failed pulse is now a 500, not `allClear: true`.
  - `/mrr` → snapshot history by month plus live current MRR. There is no forecast and no confidence. Month-over-month change is null unless both months were measured.
  - `MRRTrajectory.tsx` shows the list-price label, draws unmeasured months as gaps and uses Skeleton, QueryErrorState and EmptyState.
  - The Ledger field is renamed `customerNotePaymentsReceived30dUsd` (dollars, null when unread). The proposal prompt line now says "Customer note payments … NOT AcreOS revenue".
  - The stale `momGrowth = … : 0` entry is removed from `check-measurement-defaults.mjs`, because the line it pinned is gone.
- **Gate.** `tests/unit/founderMrrIsNeverNotePayments.test.ts` has 21 tests. Its population is derived from the founder globs plus four named founder-feeding files: 92 files, with a floor of 92.
  - It works on a TypeScript parse of comment-stripped source. It catches `payments` reads by import alias, schema namespace, `db.query.payments` or raw SQL.
  - Files that read `payments` must be on an allowlist that gives each surface's name. A function that reads `payments` may not name anything MRR or ARR.
  - The digest, `/pulse`, `/mrr` and the revenue agent must call the imported `liveMrrDetail()`. The `/mrr` path may hold no forecast or confidence words and no fractional literals, and may not zero-fill MRR.
  - Behavioural tests drive `/pulse` and `/mrr` over a fake reader.
  - Every mutation tested went red: payments sum back into the digest (three spellings), the digest dropping `liveMrrDetail`, a hand-rolled WoW with a 0 default, `/pulse` on payments, invented confidence (renamed "likelihood"), forecast copy in the chart, a missing month as 0 (pure function, route and client), a 0% change on a 0 prior, an MRR-named payments field in an allowlisted file, and a glob that stops matching.
- **Not done / next.**
  1. `agentDataResolvers.forge_revenue` and `GET /business-intelligence` sum `organizations.monthly_price_cents`, a column that does not exist. Forge's MRR is therefore always 0: the morning briefing says "Revenue data loading" and the CEO bridge says "MRR: $0". `/business-intelligence` returns 500, and `/churn` hard-codes `mrrAtRiskCents = 0`. All of these should read `liveMrrDetail()`, carry the label, and use null for "not measured".
  2. `ThePulse` is not mounted anywhere (only re-exported), so `/pulse` has no live client.
  3. The gate does not follow calls into helpers outside its population. A founder file that calls a storage helper which sums `payments` would pass.
