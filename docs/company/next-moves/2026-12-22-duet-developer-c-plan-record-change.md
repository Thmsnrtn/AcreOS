## 2026-12-22 — Duet parked lane: Pax records a subdivision plan change, on a tap

**Ledger items:** developer (c) and subdivider (c), record-change half — the scorecard's "No record-change tool (gate status, lot create/sale, plan)" (`docs/company/bar-scorecard-2026-12-07.md:423`, subdivider `:438`). The "plan" part only. Gate status is draft PR #1618, lot sale is draft PR #1622 and lot create is its own draft PR. No status change is claimed; the desk grades.

**What landed (draft PR):** `record_subdivision_plan_change`, the Pax twin of `PATCH /api/plans/:planId` for a plan's status, name and notes, in `server/ai/planChangeTools.ts`. It is in `APPROVAL_REQUIRED_TOOLS`, so Pax's call only parks an ask, and the change is recorded on the customer's tap through the approval kernel's replay. A move into `county_submitted` or `recorded` goes through the same `emitPlanStatusChange` the route uses, so the account's own automations run as they do from the plan screen. The result names what each change replaced. It is wired into the underwriting and documents roles, intent scopes, pax-controls (the waits-for-a-tap group), the capability row and inventory, the morning brief's words, and the resolver dispositions (write-pinned-absent).

**Stricter than the route, on purpose.** Each of the first two is a shape the route writes today (the test shows both):
- a recorded plan moved back to another status (the schema calls `recorded` the state that locks the plan);
- a change to a plan whose parent parcel is deleted;
- a change that changes nothing (refused, so no update stamp moves).

**For the founder (not changed here):** `PATCH /api/plans/:planId` moves a recorded plan back to draft and edits plans of deleted parcels. Whether the plan screen should refuse those is a product call. I didn't change the route.

**Not in this PR:** the plan's drawing (GeoJSON). Lots and roads are drawn on the map; Pax does not author geometry. The plan's carrying-cost fields (engineering, survey, road bond) have no write route today, so there is nothing to twin.

**Next:** the remaining parked (c) items wait on founder or product calls (agent_investor CMA credits, STR cleaning turnovers, mobile_home pad/split/billback). Next is the fallback: ratchet reductions in parked-vertical code, or a built-but-unwired hunt.
