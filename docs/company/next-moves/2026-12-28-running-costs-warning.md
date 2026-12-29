## 2026-12-28 — The founder is told when running costs pass subscription income

The founder asked for this on 2026-12-28.

**What was wrong.**

- Nothing compared what the platform costs to run with what subscriptions bring in.
- The founder's cost and runway figures counted only ledger rows marked `opex_spent`. Customer AI use, card fees and voice are posted under other categories, so most of the real bill was missing.

**What changed.**

- `server/services/finance/platformCosts.ts` is the one place that adds up what the platform cost: AI from its complete call record, outside services, card fees, hosting and other monthly bills. The runway and per-customer figures now use it, so they will read higher than before.
- `running_costs_check` runs daily at 15:20 UTC. When the last 30 days cost more than a month of subscriptions, it emails the founder and raises an alert, at most once every 30 days. When income covers the costs again, it closes the alert.
- It only tells. It pauses nothing, changes no price and spends nothing.

**Proof.** `runningCostsWarning.realdb.test.ts` runs the check against a real database: costs over, costs covered, no paying customers, a second day, a failed email. Fifteen deliberate breaks each fail a test. The neighbouring test files pass. `npm run check`: rc 0.

**Left open.**

- It says nothing until somebody pays, because with no income the answer is always yes. The daily AI ceiling covers that time.
- Hosting is taken as $24 a month until `FLY_INFRA_MONTHLY_USD` is set, and the email says so. Other bills count once `OTHER_INFRA_MONTHLY_USD` is set. A second set of estimates in `shared/schema/subscription-analytics.ts` assumes different figures; the real bills should replace both.
- Income is list price, not money collected.
