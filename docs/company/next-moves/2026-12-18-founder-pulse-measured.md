## 2026-12-18 — /api/founder/pulse serves measured burn and decisions, not constants

Cloud lane, self-operation program. Stacked on the founder-MRR-readers branch
(`claude/founder-mrr-readers-canonical-1797610000`), which recorded these two
as found-not-fixed (its carry 4).

- **Burn.** `burnRateCents` was `BURN_RATE_CENTS = 2400` (~$24/mo), served
  whatever the ledger said. It is now `computeRunway()`'s base-scenario
  monthly costs, the same figure `GET /api/founder/money/summary` serves,
  carried with `burnRateLabel`. If the runway model can't be read, the value
  is `null` (not measured).
- **Decisions waiting.** `decisionsWaiting` was a literal `0`. It is now
  `countPendingDecisions()`, the count the needs-you union reads. If the
  inbox can't be read, the value is `null`, not "none waiting".
- **Proof.** `tests/unit/founderPulseIsMeasured.test.ts` checks each figure
  at two source values and with the source throwing. Putting both constants
  back turns 5 of its 6 cases red. The remaining case is the source count of
  0, which a 0 constant can't be told apart from.
- **Unchanged.** `runwayMonths` stays `null`, labelled "Founder-funded" (no
  runway figure is claimed). The founder-draw and OKR fields are charter
  targets, not measurements. The route still has no client caller.
