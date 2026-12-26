## 2026-12-19 — Developer support drill set for developer (e) (Duet engineering lane, parked verticals)

**Done (draft PR, branch `claude/duet-developer-e-support-drills`):**
- Targets ledger item `developer (e)` (Support drills). Adds evidence only; it claims no status change. The desk grades.
- `tests/unit/developerSupportDrills.test.ts`: drills 1 to 4 through the real permit-tracker routes (template, gate update, checklist read, stalled read), the real support read `get_permit_gates_view`, and the real desk decision and pricing lock routes (only `db` mocked by table name, the decision kit and store captured, clock pinned).
- `tests/unit/developerSupportDrillsResolver.test.ts`: the "Pax told me X" resolver leg, a grounded "your plat gate is recorded as in review, not approved" correction and an escalation.
- Record: `docs/evidence/2026-12-19/developer-support-drills.md`, with a 25 of 25 mutation table.
- Precedent: the buy-and-hold set (`docs/evidence/2026-11-24/buy-hold-support-drills.md`) and this lane's multifamily, mobile home, hybrid, subdivider, commercial, short-term rental and creative finance sets.
- No fenced file and no core-vertical file was edited. No product code changed. The permit, desk and lot-pricing routes are shared with the subdivider persona; this PR only imports them.

**Finding for the desk (no status claimed):** the walk's Pax finding (no developer-relevant Pax surface) is out of date on main: `get_permit_gates_view`, `get_subdivision_decision_view` and `get_lot_pricing_view` exist on both paths, with dispositions in the register, and drill 3 runs one of them. No write tool exists.

**BLOCKED: developer (c) Pax wiring, a record-change tool (for example, recording a permit gate's status)** / a founder or cloud-lane change to the fenced register. A new tool needs entries in `scripts/resolver-dispositions.json` (and `_view` twins in `server/ai/supportAgent.ts` and `server/ai/paxSupportResolver.ts`), all fenced. The shape of those entries is written in `2026-12-19-duet-multifamily-e-support-drills.md`. Whether the existing reads already meet `developer (c)` is the desk's call.

**Next:** the (e) drill sets for agent_investor and fix_and_flip. Then (a) and (b).
