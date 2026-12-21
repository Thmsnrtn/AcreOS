## 2026-12-19 — Creative finance support drill set for creative_finance (e) (Duet engineering lane, parked verticals)

**Done (draft PR, branch `claude/duet-creative-finance-e-support-drills`):**
- Targets ledger item `creative_finance (e)` (Support drills). Adds evidence only; it claims no status change. The desk grades.
- `tests/unit/creativeFinanceSupportDrills.test.ts`: drills 1 to 4 through the real Close & Carry route (`POST /api/notes/from-deal/:dealId`), the real activation chokepoint (`PUT /api/notes/:id` and `POST /api/notes/:id/originate`, with the real `persistAtrDetermination` and the real activation decision), the real support read `get_notes_book`, and the real dunning read (`GET /api/notes/:id/dunning`). Only `db` and an organization-scoped storage harness are mocked; the clock is pinned.
- `tests/unit/creativeFinanceSupportDrillsResolver.test.ts`: the "Pax told me X" resolver leg, a grounded "the carried note is behind, not current" correction and an escalation.
- Record: `docs/evidence/2026-12-19/creative-finance-support-drills.md`, with a 22 of 22 mutation table.
- Precedent: the notes set (`docs/evidence/2026-11-23/notes-support-drills.md`), the buy-and-hold set, and this lane's multifamily, mobile home, hybrid, subdivider, commercial and short-term rental sets.
- No fenced file and no core-vertical file was edited. No product code changed. The carry, origination and dunning rails are shared with the notes book and the land flip carry; this PR only imports them.

**Observation for the desk (no status claimed):** `get_notes_book` does not carry a serviced note's `originatingDealId`, so the support path cannot say which deal a carried note came from. It changes no answer in these drills.

**BLOCKED: creative_finance (c) Pax wiring for origination and ability-to-repay** / a founder or cloud-lane change to the fenced register. The 2026-12-01 walk (Leg 12) found no Pax tool that originates a note or records an ability-to-repay determination; Pax reads the book only. A new tool needs entries in `scripts/resolver-dispositions.json` (and `_view` twins in `server/ai/supportAgent.ts` and `server/ai/paxSupportResolver.ts`), all fenced. The shape of those entries is written in `2026-12-19-duet-multifamily-e-support-drills.md`. Whether the existing read family already meets `creative_finance (c)` (BUILT-UNPROVEN) is the desk's call.

**Next:** the (e) drill sets for developer, agent_investor and fix_and_flip. Then (a) and (b).
