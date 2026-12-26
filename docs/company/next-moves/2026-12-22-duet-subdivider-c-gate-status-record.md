## 2026-12-22 — Duet parked lane: Pax records a permit gate's status

Ledger items targeted: subdivider (c) and developer (c) Pax wiring, the "gate status" part of the record-change gap the bar scorecard names (`docs/company/bar-scorecard-2026-12-07.md` V5 for developer: "No record-change tool (gate status, lot create/sale, plan)"; V5 for subdivider: "Write tools + live exercise"). The two verticals share the subdivision workspace, so one tool serves both. No status claim; the desk grades.

Why: Pax could read a parent parcel's permit gates, decision desk and lot pricing, but only the permit tracker (`PATCH /api/permit-gates/:gateId`) could record where a gate stands.

Done:
- `record_permit_gate_status` (`server/ai/subdivisionRecordTools.ts` `paxRecordPermitGateStatus`, case and definition in `server/ai/tools.ts`): the same row the PATCH route writes, under the same rules. The parcel and checklist must be this org's; the update is org-scoped; the tax-hold refusal the route runs (`refuseRedeemableDeedSpend(…, "A permit step")`) runs here as `taxHoldRefusal` on the same parent parcel before anything is written; and the same `emitPermitGateApproved` milestone fires only on a genuine transition into approved, with the parcel's address and the next gate, exactly as the route resolves them. This follows the buy-and-hold rent record, which fires its route's post-commit emits.
- Three deliberate differences from the route. The gate is named as `get_permit_gates` shows it (parent parcel + gate key, plus the checklist id when the parcel has two checklists with that gate), because the read never shapes a gate's row id. No contact name, email, phone or notes are taken, matching the reads, which never shape county contacts. Every date is checked as a real calendar date and nothing is cleared: a field not given is left as recorded. Marking a gate approved fills in no completed date.
- The writer has its own module so `tests/unit/paxSubdivisionTools.test.ts`, which pins the reads as non-writing, stays true; `subdivisionTools.ts` only exports its parcel helpers for the writer. The `*Tools.ts` name keeps it a tool module for `paxCoverageRelayRule.test.ts`.
- Registered like the other ledger records: underwriting and documents role lists, app intents (door map, scope deal_write, the same door as `get_permit_gates` and the same scope as `update_property`), a pax-controls record line on the deals rail, a capability row (family subdivision, receipt "own"), the regenerated capability inventory doc, and a `write-pinned-absent` resolver disposition. It leaves one "What Pax did" receipt; `paxReceiptsAreComplete.test.ts` has its fixture, stubbed at the module seam like the rent writers.
- `tests/unit/paxRecordPermitGateStatus.realdb.test.ts`: 8 cases through `executeTool` as the org owner, on a repo-built database. Main: 8 of 8 red. Branch: 8 of 8 green. Mutations, 7 of 7 caught: parcel scope dropped from the gate lookup; tax hold dropped; milestone fired on every approved; a contact name stored; an ambiguous gate key taking the first match; the calendar check dropped; approved inventing a completed date.

Not in this change:
- Lot create or sale, and plan records, the rest of the scorecard's named gap. Lot sale moves money-adjacent state and plan status fires `plat.submitted` and `subdivision.phase_recorded`; each is its own item.
- Creating a checklist or a gate. This tool only records gates the operator already tracks.
- The live (a) walk with receipts, which needs staging.
- Overlap with PRs 1616 and 1617: all three add a tool to the same two role-list lines in `server/ai/tools.ts`, and 1617 also touches the same lines in `paxReceiptsAreComplete.test.ts` and the capability inventory doc, so whichever merges later needs a small merge there.

Next: agent-investor reads.
