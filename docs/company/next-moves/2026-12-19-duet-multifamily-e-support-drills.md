## 2026-12-19 — Multifamily support drill set for multifamily (e) (Duet engineering lane, parked verticals)

**Done (draft PR, branch `claude/duet-multifamily-e-support-drills`):**
- Targets ledger item `multifamily (e)` (Support drills). Adds evidence only; it claims no status change. The desk grades.
- `tests/unit/multifamilySupportDrills.test.ts`: drills 1 to 4 through the real support read `get_property_performance_view` (real T-12 path, only `db` mocked) and the real rent-roll preview and import handlers.
- `tests/unit/multifamilySupportDrillsResolver.test.ts`: the "Pax told me X" resolver leg, a grounded correction and an escalation when nothing is recorded.
- Record: `docs/evidence/2026-12-19/multifamily-support-drills.md`, with a 10 of 10 mutation table.
- Precedent: the buy-and-hold set (`docs/evidence/2026-11-24/buy-hold-support-drills.md`, `tests/unit/buyHoldSupportDrills.test.ts`, `tests/unit/buyHoldSupportDrillsResolver.test.ts`).
- No fenced file was edited. No product code changed.

**Note on the brief's reading list:** `docs/company/promised-bar-2026-11.md` is not in the repo at this head. The bar definitions were taken from `docs/company/bar-scorecard-2026-12-07.md` (Method).

**BLOCKED: (c) Pax wiring for every parked vertical that needs a NEW Pax tool** / a founder or cloud-lane change to the fenced register.
- Why: `tests/unit/paxResolverCoverage.test.ts` requires every `executeTool` case to have an entry in `scripts/resolver-dispositions.json`, which this lane may not edit. Read tools also conventionally get a support `_view` twin in `server/ai/supportAgent.ts` and `server/ai/paxSupportResolver.ts`, both fenced.
- The exact change each new tool would need:
  - a new write tool `<name>`: add `{"tool":"<name>","disposition":"write-pinned-absent"}` to `scripts/resolver-dispositions.json`;
  - a new read tool `<name>`: add `{"tool":"<name>","disposition":"variant","variant":"<name>_view"}`, add the `<name>_view` case to `executeSupportTool` in `server/ai/supportAgent.ts` (dispatching to the same helper, read-only), and add `"<name>_view"` to `RESOLVER_TOOL_NAMES` in `server/ai/paxSupportResolver.ts`.
- Candidate gaps seen in the 2026-12-01 walks: multifamily has no Pax tool that records an operating expense (the T-12 reads one through `get_property_performance`); mobile_home has no pad, meter, billback or chattel tool; agent_investor has no commission tool (AI-DEF-3); developer and hybrid have no vertical tool family. `creative_finance (c)` and `agent_investor (c)` are BUILT-UNPROVEN and need a staging walk, which this lane cannot run.

**Next:** (e) drill sets for mobile_home and hybrid (5 OWED each), then subdivider, commercial, short_term_rental, creative_finance (4 OWED each), then developer, agent_investor, fix_and_flip. Then (a) and (b). Fallback: ratchet cuts and an unwired-code report inside parked-vertical code.
