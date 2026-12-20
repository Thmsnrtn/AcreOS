## 2026-12-19 — Mobile home support drill set for mobile_home (e) (Duet engineering lane, parked verticals)

**Done (draft PR, branch `claude/duet-mobile-home-e-support-drills`):**
- Targets ledger item `mobile_home (e)` (Support drills). Adds evidence only; it claims no status change. The desk grades.
- `tests/unit/mobileHomeSupportDrills.test.ts`: drills 1 to 4 through the real billback and lot-rent-split routes and the real support read `get_rent_roll_view` (only `db` mocked, clock pinned).
- `tests/unit/mobileHomeSupportDrillsResolver.test.ts`: the "Pax told me X" resolver leg, a grounded occupancy correction and an escalation.
- Record: `docs/evidence/2026-12-19/mobile-home-support-drills.md`, with a 10 of 10 mutation table.
- Precedent: the buy-and-hold set (`docs/evidence/2026-11-24/buy-hold-support-drills.md`) and this lane's multifamily set.
- No fenced file was edited. No product code changed.

**Filed: MH-DEF-3.** The mobile home persona voice (`server/services/pax/personas.ts`) still says AcreOS has no in-product utility billback, but the Units tab now offers "Split a utility bill". Details and cure shape are in the record. Next in this lane: a separate draft PR that cures it with a test red on main.

**BLOCKED: mobile_home (c) Pax wiring** / a founder or cloud-lane change to the fenced register. A pad, meter-read or billback Pax tool needs entries in `scripts/resolver-dispositions.json` (and read twins in `server/ai/supportAgent.ts` and `server/ai/paxSupportResolver.ts`), all fenced. The exact entries are written in `2026-12-19-duet-multifamily-e-support-drills.md`.

**Next:** MH-DEF-3 cure PR, then the (e) drill set for hybrid, then subdivider, commercial, short_term_rental, creative_finance, then developer, agent_investor, fix_and_flip. Then (a) and (b).
