## 2026-12-19 — Short-term rental support drill set for short_term_rental (e) (Duet engineering lane, parked verticals)

**Done (draft PR, branch `claude/duet-short-term-rental-e-support-drills`):**
- Targets ledger item `short_term_rental (e)` (Support drills). Adds evidence only; it claims no status change. The desk grades.
- `tests/unit/strSupportDrills.test.ts`: drills 1 to 4 through the real per-stay P&L, metrics, stay writer and CSV import routes, and the real support reads `get_str_stays_view` and `get_str_performance_view` (only `db` mocked by table name, clock pinned).
- `tests/unit/strSupportDrillsResolver.test.ts`: the "Pax told me X" resolver leg, a grounded "two stays are recorded" correction and an escalation.
- Record: `docs/evidence/2026-12-19/short-term-rental-support-drills.md`, with a 19 of 19 mutation table.
- Precedent: the buy-and-hold set (`docs/evidence/2026-11-24/buy-hold-support-drills.md`) and this lane's multifamily, mobile home, hybrid, subdivider and commercial sets.
- No fenced file and no core-vertical file was edited. No product code changed. The rent ledger routes are shared rental code; this PR only imports them.

**Finding for the desk (no status claimed):** the walk's STR-DEF-3 (Pax has no STR surface) is partly cured on main: the stays, performance and underwriting-decision reads exist on both the chat and support paths, with dispositions in the register, and this PR's drill 3 runs two of them. The cure shape the walk named also includes "one record-change with receipts", and no STR write tool exists.

**BLOCKED: short_term_rental (c) Pax wiring, the record-change tool** / a founder or cloud-lane change to the fenced register. A new STR write tool needs entries in `scripts/resolver-dispositions.json` (and twins in `server/ai/supportAgent.ts` and `server/ai/paxSupportResolver.ts`), all fenced. The shape of those entries is written in `2026-12-19-duet-multifamily-e-support-drills.md`. Whether the existing reads already meet `short_term_rental (c)` is the desk's call.

**Next:** the (e) drill set for creative_finance, then developer, agent_investor, fix_and_flip. Then (a) and (b).
