## 2026-12-19 — Agent-investor support drill set for agent_investor (e) (Duet engineering lane, parked verticals)

**Done (draft PR, branch `claude/duet-agent-investor-e-support-drills`):**
- Targets ledger item `agent_investor (e)` (Support drills). Adds evidence only; it claims no status change. The desk grades.
- `tests/unit/agentInvestorSupportDrills.test.ts`: drills 1 to 4 through the real deal close paths (Kanban stage, swipe advance, form PUT), the real commission routes and service (sealed store, the org's own rates and split), the real payment route and summary, the real support read `get_commission_summary_view`, and the real assignment and book checks (only `db` and `storage` mocked, clock pinned).
- `tests/unit/agentInvestorSupportDrillsResolver.test.ts`: the "Pax told me X" resolver leg (AI-DEF-3), a grounded "Avery's commission is recorded as $9,600.00 owed" answer and an escalation.
- Record: `docs/evidence/2026-12-19/agent-investor-support-drills.md`, with a 21 of 21 mutation table (second run; the first run's survivor is recorded there).
- Precedent: the buy-and-hold set (`docs/evidence/2026-11-24/buy-hold-support-drills.md`), `dealStageCloseCommission.test.ts` and `agentInvestorCommissionRoutes.test.ts` for the harness, and this lane's earlier (e) sets.
- No fenced file and no core-vertical file was edited. No product code changed.

**Observations for the desk (from reading the code; not changed):** paying a commission id that is not in this account answers as an internal error rather than a not-found, and a payment above what is outstanding is accepted (the summary's outstanding goes below zero). Both are candidates for a small fix in `server/routes-organization.ts` and `server/services/commissionService.ts`; the desk decides.

**BLOCKED: agent_investor (c) Pax wiring beyond the read (for example, recording a commission payment through Pax)** / a founder or cloud-lane change to the fenced register. A new tool needs entries in `scripts/resolver-dispositions.json` (and `_view` twins in `server/ai/supportAgent.ts` and `server/ai/paxSupportResolver.ts`), all fenced. The shape of those entries is written in `2026-12-19-duet-multifamily-e-support-drills.md`. Whether the existing commission read already meets `agent_investor (c)` is the desk's call.

**Next:** the (e) drill set for fix_and_flip. Then (a) and (b).
