## 2026-12-22 — Duet parked lane (fallback): built-but-unwired hunt across the ten parked verticals

**How:** `node scripts/lint-reachability.mjs --report` on main 8766a38 (every unreached export, module orphan, table with no writer or no reader, and unregistered route), read against the parked verticals; plus every route in the parked route files checked for a caller in `client/src` or `shared`. Nothing was deleted. Deletions and wiring choices are the founder's call. This targets no ledger item and claims no status change.

**Found and already fixed in a draft PR:**
- fix_and_flip: the bid PDF upload (`POST /api/rehabs/:id/bids/extract-pdf`) refused every PDF, because pdf-parse 2.4.5 has no default export. Draft PR #1634.

**Found, not changed (for the founder):**

1. **subdivider / developer: `POST /api/lots/:childId/realize-cogs` has no screen.** It books a lot's allocated basis as cost of goods, marks the lot sold and withdraws its listings (`server/routes-lot-basis.ts`). No file in `client/src` calls it. The only other path to it is the Pax tool in draft PR #1622 (`record_lot_sale`), which is stricter than the route (refuses an overwrite, a tax hold, and a missing closing date). The change I'd make, on your word: a "Record sale" action on the lot row of the subdivision screen that calls the route, after the route takes #1622's three refusals.

2. **agent_investor: the CMA PDF and its table are never reached.** `server/services/cmaPdfService.ts` (`generateCmaPdf`) is imported by no production file, and the `cma_reports` table (`shared/schema/subscription-analytics.ts`) has no writer and no reader. The live CMA is `GET /api/deals/:id/cma`, shown by `client/src/components/deals/CmaPanel.tsx`, and it neither renders a PDF nor saves a report. Wiring a download would reuse the panel's data and spend no new ATTOM credits; saving reports would need a decision on what a saved CMA means once its comps age. Both are product calls, so I left them.

3. **Outside the parked lane, noted only:** `server/services/depreciationService.ts` (MACRS schedules for rental and commercial property) is imported by no production file, and `depreciation_schedules` has no writer and no reader. It serves buy-and-hold, a core vertical, as much as multifamily and commercial, so it is not this lane's to wire.

**Checked and clean:** every route in the parked route files (flip analyzer and decision, rehabs, rehab photos, construction draws, contractors, bid estimates, subdivisions, subdivision plans and decision, lot basis and pricing, mobile home, multifamily, STR and commercial underwriting, creative finance and agent own-book decisions, investor analytics) has a caller in `client/src` by a path search (a heuristic: it matches the path text, not a traced call), except `realize-cogs` above. The earlier lane reports already cover the two parked tables nobody writes (flip W-9 documents, county subdivision timelines).

**Next:** watch CI on the lane's open drafts and fix any red on its own branch. After #1624 lands, merge main into #1618 and #1622 and re-run their tests and ratchets.
