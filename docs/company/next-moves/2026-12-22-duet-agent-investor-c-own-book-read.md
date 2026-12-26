## 2026-12-22 — Duet parked lane: Pax reads the agent-investor own-book desk and the dual-agency record

Targets `agent_investor` (c) Pax wiring (ledger: BUILT-UNPROVEN). No status claim; the desk grades.

Done:
- New read-only module `server/ai/agentInvestorTools.ts` with two shared reads:
  - `paxGetAgentOwnBookDecision`: the latest decision the own-book desk (`routes-agent-own-book-decision.ts`) recorded under the `agent_investor` pack for one property, as frozen, with the cited `agent_own_book_valuation` scenario's figures and every input with the origin the engine froze for it. Says plainly when none is recorded.
  - `paxGetDualAgencyRecord`: the book tag (an untagged deal reads as client, as the schema says) and the dual-agency tracker the operator recorded on one deal. Record only; no determination.
- Registered as `get_agent_own_book_decision` (finance / financial_read) and `get_dual_agency_record` (deals / deal_read), with support twins `*_view`, following the `get_creative_finance_decision` precedent: tools.ts definition, pause-safe list and case; supportAgent.ts definition, pause-safe list and case; pax-controls; intentScopes; paxSupportResolver subset; resolver-dispositions `variant`; capability rows (family agent_investor, roles executive and assistant like `get_commission_summary`); inventory regenerated.
- `tests/unit/paxAgentInvestorReads.realdb.test.ts`: 7 cases, decisions recorded through the real desk route. Main 7 of 7 red; branch 7 of 7 green. Mutations 8 of 8 caught (decision org filter, pack filter, deal org filter, removed-deal filter, untagged read as own book, every input marked operator-provided, fractional ids accepted, support twin passing the wrong deal).

Not in this change:
- No write: recording an own-book decision stays the desk's, and the dual-agency tracker stays a human PUT.
- The scenario read's own org filter is defence in depth; no test can reach it, because a decision only cites its own account's scenario.
- The underwriting and documents role bundles are left as they are (the agent_investor family's commission read is not in them either).
- A live staging exercise.

Next: watch #1513 and #1615 to #1619; then the subdivider/developer lot records if the queue allows.
