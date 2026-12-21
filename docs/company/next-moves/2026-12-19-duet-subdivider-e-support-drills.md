## 2026-12-19 — Subdivider support drill set for subdivider (e) (Duet engineering lane, parked verticals)

**Done (draft PR, branch `claude/duet-subdivider-e-support-drills`):**
- Targets ledger item `subdivider (e)` (Support drills). Adds evidence only; it claims no status change. The desk grades.
- `tests/unit/subdividerSupportDrills.test.ts`: drills 1 to 4 through the real basis-allocation and realize-COGS routes, the real lot-pricing lock route and the real support read `get_lot_pricing_view` (only `db`, the scenario lookup and the listing withdrawal mocked at their seams, clock pinned).
- `tests/unit/subdividerSupportDrillsResolver.test.ts`: the "Pax told me X" resolver leg, a grounded "Lot 2 is locked at your own $195,000" correction and an escalation.
- Record: `docs/evidence/2026-12-19/subdivider-support-drills.md`, with a 15 of 15 mutation table.
- Precedent: the buy-and-hold set (`docs/evidence/2026-11-24/buy-hold-support-drills.md`) and this lane's multifamily, mobile home and hybrid sets.
- No fenced file and no core-vertical file was edited. No product code changed.

**Observation (product call, not a defect claim):** a lock saved with no feasibility scenario on file answers the operator's review date back as `null` and keeps it nowhere. Details in the record.

**BLOCKED: subdivider (c) Pax wiring** / a founder or cloud-lane change to the fenced register. Any new subdivider Pax tool needs entries in `scripts/resolver-dispositions.json` (and read twins in `server/ai/supportAgent.ts` and `server/ai/paxSupportResolver.ts`), all fenced. The shape of those entries is written in `2026-12-19-duet-multifamily-e-support-drills.md`.

**Next:** the (e) drill set for commercial, short_term_rental, creative_finance, then developer, agent_investor, fix_and_flip. Then (a) and (b).
