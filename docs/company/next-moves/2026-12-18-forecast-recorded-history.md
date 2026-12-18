## 2026-12-18 — the founder forecast reads recorded MRR history and says when it has none

Cloud lane, self-operation program. Stacked on the founder-MRR-readers branch
(`claude/founder-mrr-readers-canonical-1797610000`), which recorded these as
found-not-fixed.

- **`projectMRR()` manufactured its history.** It rebuilt six past months from
  today's paying orgs, filtered by `createdAt`. That series can only go up,
  because it never sees a churned customer. Every growth rate, 90% band and
  milestone date ("$10K by June, high confidence") was read off it. With one
  growth rate or none, it also made up a "30% variance".

  The history is now `mrr_snapshots`: the latest snapshot in each of the last
  six calendar months, with empty months left out. With fewer than
  `MIN_HISTORY_MONTHS_FOR_TREND` (3) recorded months there is no trend:
  `growthRatePct` is `null`, there are no projections, and every milestone is
  "not measured" with a `trendUnavailableReason`. The response now carries
  `historyBasis` and `history`.
- **`calculateRunway()` treated an unreadable AI-spend ledger as $0.** That
  understated burn and overstated runway. Burn, net burn, profitability and
  runway are now `null` with a "not measured" recommendation. The resolver
  sends dollars as a fixed-2 string, and that string is parsed.
- **The `ledger_finance` resolver turned a failed spend read into
  `"0.00"`.** It now returns `null`. The CEO bridge's "AI spend this week"
  line already printed "not measured" for null; now it actually gets one.
- **Readers updated.** The CEO bridge's `show forecast` command and the
  (unmounted) `ForecastPanel` now say "not measured" instead of printing
  `0%`, made-up dates or "Calculating…".
- **Proof.** `tests/unit/forecastReadsRecordedHistory.test.ts` has 9 cases.
  Against the pre-change forecaster and resolver, 7 fail. The 2 that pass
  don't depend on the change: the "measured spend is counted" case, and the
  declining-history case, which the old code also happened to report as
  decline.

Carry: `currentMRR` is still this module's own tier-price sum (or a fresh
snapshot). It is not `liveMrrDetail()`. They should agree, but the forecast
does not yet consume the canonical function.
