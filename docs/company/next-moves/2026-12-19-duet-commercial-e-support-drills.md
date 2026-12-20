## 2026-12-19 — Commercial support drill set for commercial (e) (Duet engineering lane, parked verticals)

**Done (draft PR, branch `claude/duet-commercial-e-support-drills`):**
- Targets ledger item `commercial (e)` (Support drills). Adds evidence only; it claims no status change. The desk grades.
- `tests/unit/commercialSupportDrills.test.ts`: drills 1 to 4 through the real CAM reconciliation route, the real statutory and contractual late-fee routes, and the real support read `get_lease_cam_status_view` (only `db` mocked by table name, clock pinned).
- `tests/unit/commercialSupportDrillsResolver.test.ts`: the "Pax told me X" resolver leg, a grounded "the $1,500.00 balance is provisional on 3 months" correction and an escalation.
- Record: `docs/evidence/2026-12-19/commercial-support-drills.md`, with a 16 of 16 mutation table.
- Precedent: the buy-and-hold set (`docs/evidence/2026-11-24/buy-hold-support-drills.md`) and this lane's multifamily, mobile home, hybrid and subdivider sets.
- No fenced file and no core-vertical file was edited. No product code changed. The rent ledger routes are shared rental code; this PR only imports them.

**Context, not new:** COM-DEF-1 (the commercial sample seed creates no lease or CAM pool) from the 2026-12-01 walk still stands. It is a bar-(d) item and outside this lane.

**BLOCKED: commercial (c) Pax wiring** / a founder or cloud-lane change to the fenced register. Any new commercial Pax tool needs entries in `scripts/resolver-dispositions.json` (and read twins in `server/ai/supportAgent.ts` and `server/ai/paxSupportResolver.ts`), all fenced. The shape of those entries is written in `2026-12-19-duet-multifamily-e-support-drills.md`.

**Next:** the (e) drill set for short_term_rental and creative_finance, then developer, agent_investor, fix_and_flip. Then (a) and (b).
