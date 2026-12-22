## 2026-12-22 — Duet parked lane: Pax splits a parcel into lots, on a tap

**Ledger items:** developer (c) and subdivider (c), record-change half — the scorecard's "No record-change tool (gate status, lot create/sale, plan)" (`docs/company/bar-scorecard-2026-12-07.md:423`, subdivider `:438`). Lot create only. Gate status is draft PR #1618 and lot sale is draft PR #1622. No status change is claimed; the desk grades.

**What landed (draft PR):** `create_subdivision_lots`, the Pax twin of `POST /api/parcels/:id/lots`, in `server/ai/lotCreateTools.ts`. It is in `APPROVAL_REQUIRED_TOOLS`, so Pax's call only parks an ask. Lots are created on the customer's tap through the approval kernel's replay. It is wired into the underwriting and documents roles, intent scopes, pax-controls (the waits-for-a-tap group), the capability row and inventory, the morning brief's words, and the resolver dispositions (write-pinned-absent).

**Stricter than the route, on purpose.** Each of these is a shape the route writes today:
- a lot number already used by a live lot of the same parent (the test shows the route writing a second "Lot 7");
- a lot number named twice in one ask;
- a `subdivisionPlanId` that is not a plan of this parent in this account (the route stores any well-formed id);
- a deleted parent (the route reads the parent without the live-book filter).

**For the founder (not changed here):** the route `POST /api/parcels/:id/lots` accepts all four shapes above. Whether the screen should refuse duplicate lot numbers and foreign plan ids is a product call. I didn't change the route.

**Not built, and why:**
- agent_investor (c) "CMA-on-deal tool": the CMA runs through the ATTOM seam (`server/services/residentialComps.ts`), which meters the account's credits per lookup (comps 20¢, valuation 10¢). No Pax tool spends metered lookup credits today. Whether Pax may do that, and whether only on a tap, is a founder call. BLOCKED: Pax spending ATTOM credits / founder ruling on metered lookups from Pax.
- agent_investor (c) disclosure read: already in draft PR #1620.

**Next:** developer (c) "plan" record change; then the fallback (ratchet reductions, or a built-but-unwired hunt).
