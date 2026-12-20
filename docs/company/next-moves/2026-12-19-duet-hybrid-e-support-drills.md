## 2026-12-19 — Hybrid support drill set for hybrid (e) (Duet engineering lane, parked verticals)

**Done (draft PR, branch `claude/duet-hybrid-e-support-drills`):**
- Targets ledger item `hybrid (e)` (Support drills). Adds evidence only; it claims no status change. The desk grades.
- `tests/unit/hybridSupportDrills.test.ts`: drills 1 to 4 at the land-to-notes seam, through the real Finance delinquency route, the real Close & carry route, the real property delete route and the real support read `get_note_delinquency_ladder_view` (only `db` and the storage facade's row reads mocked, clock pinned).
- `tests/unit/hybridSupportDrillsResolver.test.ts`: the "Pax told me X" resolver leg, a grounded "your note is 32 days past due" correction and an escalation.
- Record: `docs/evidence/2026-12-19/hybrid-support-drills.md`, with an 11 of 11 mutation table.
- Precedent: the buy-and-hold set (`docs/evidence/2026-11-24/buy-hold-support-drills.md`) and this lane's multifamily and mobile home sets.
- No fenced file and no core note or land file was edited. No product code changed.

**Observation for the core notes lane (not this lane's to change):** `client/src/pages/portfolio.tsx` labels the serviced 31 to 60 day aging bucket "60 days" ("60 days late" to a screen reader), so a note 32 days late reads as 60. Cure shape: label each bucket by its range. Details in the record.

**BLOCKED: hybrid (c) Pax wiring** / a founder or cloud-lane change to the fenced register. Any new hybrid Pax tool needs entries in `scripts/resolver-dispositions.json` (and read twins in `server/ai/supportAgent.ts` and `server/ai/paxSupportResolver.ts`), all fenced. The shape of those entries is written in `2026-12-19-duet-multifamily-e-support-drills.md`.

**Next:** the (e) drill set for subdivider, commercial, short_term_rental, creative_finance, then developer, agent_investor, fix_and_flip. Then (a) and (b).
