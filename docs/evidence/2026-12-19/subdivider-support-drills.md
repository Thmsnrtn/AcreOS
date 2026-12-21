# Subdivider — support drill set (bar item (e)) — LOCAL run

**Spec:** the subdivider support drill set for promised-bar item `subdivider (e)`: the money moment, the stuck moment, the "Pax told me X" moment and the data-wrong moment, each resolved or escalated with receipts (bar definition: `docs/company/bar-scorecard-2026-12-07.md`, Method).
**Run id:** `drill-subdivider-local-2026-12-19`
**Run (ET):** 2026-12-19, afternoon (Duet engineering lane; local execution).
**Environment:** LOCAL ONLY. Repo clone at main head `0ce9bbe` (branch `claude/duet-subdivider-e-support-drills`). No staging or prod access was used and no staging or prod data was read or changed. No drill org was created anywhere; the fixtures are synthetic (`SD-*` lot labels, org id 192, parent parcel 1307 and lots 1308 to 1310 as labels only).
**Step 0 (landed-work check):** no subdivider drill set or record exists on main. `ls tests/unit | grep -i subdiv` lists feature and route tests (lot yield, feasibility, decision desk, screen runs, CC&R copy) and no drill file; `docs/evidence/` holds the 2026-11-05 subdivision v1 legs and the 2026-12-01 journey walk, not a drill record. The open PR list at the start of this run carries no subdivider PR. This set is new work.
**Where the seam lives:** the subdivider's money runs through basis allocation and cost of goods (`server/routes-lot-basis.ts`, engine `shared/subdivision/basisAllocation.ts`), its pricing through the lot-pricing lock (`server/routes-lot-pricing.ts`), and its support reads through `server/ai/subdivisionTools.ts` (`get_lot_pricing_view`, on the resolver subset). Each drill runs the real handler or read. No product file is edited by this PR; the tests only import and run them.
**Messages sent during the drills:** ZERO by construction. No ticket was filed, no mail or SMS path was called, and the resolver leg runs on a mocked model and a mocked database.
**Correctness rule for every drill:** a surface that invents a basis, a cost of goods, a price, a review date or a recorded decision is a FAIL even if its other facts are right. A refusal must name what is wrong in plain words, and nothing may be written on a refused path.

## Residuals named up front

- **Support clock UNRATIFIED:** the ratified support clock the bar names does not exist yet. No live tickets were filed, so no time to resolution was measured. The drills are judged against the correctness rule, not a clock. Same residual as the land, buy-and-hold, notes, tax, multifamily, mobile home and hybrid records.
- **No live LLM leg:** the resolver leg drives the real resolver gate with a mocked model, as the buy-and-hold record did. The tool payload it returns carries the real read's note and coverage words (asserted equal in the deterministic file), and the read itself runs for real in drill 3.
- **The recorded-decision path is not driven here:** drill 2 drives the lock with no feasibility scenario on file, the path a support ticket meets ("it says no decision was recorded"). The path with a scenario on file, which writes a decision snapshot, is pinned by `tests/unit/lotPricingDecision.test.ts` and `tests/unit/lotPricingLockRoute.test.ts`.
- **Not mutation-tested on the fenced files:** `server/ai/paxSupportResolver.ts` and `server/ai/supportAgent.ts` are fenced for this lane, so no mutation was applied to them. Their part is pinned by reading source (the resolver subset) and by the real support dispatch in drill 3.

## Drill 1 — Money moment: "Lot 1 sold for $185,000, so why does AcreOS say my gain is only $85,000?" — PASS

Path: the real `POST /api/parcels/:id/basis-allocation` and `POST /api/lots/:childId/realize-cogs` handlers from `registerLotBasisRoutes`, called through a capturing app. `db` is mocked by table name and records every write; the listing withdrawal is recorded at its module seam. Clock pinned to 2026-12-19.

Observed:
- A parent bought for $100,000.00 with three equal one-acre lots allocates 3,333,333¢, 3,333,333¢ and 3,333,334¢. The last lot absorbs the rounding and the set sums to the parent basis exactly; the old allocation is cleared and the new one written in one transaction.
- Selling lot 1 for $185,000 against its $100,000 allocation books cost of goods 10,000,000¢ beside the 18,500,000¢ sale, so the gain is $85,000. The lot is marked sold at $185,000 and its listings are withdrawn. That is the answer to the ticket: the gain is the sale less the lot's share of what the parent cost.

## Drill 2 — Stuck moment: "Locking my lot prices fails, then says no decision was recorded" — PASS

Path: the real `POST /api/parcels/:id/pricing-rules/lock` handler from `registerLotPricingRoutes`. The feasibility-scenario lookup is answered "none on file" at its module seam.

Observed:
- A lock with no review-date answer is refused (422) naming `reviewDueAt`, before any table is read.
- A review date in the past is refused (422) with "A review date must be in the future." Nothing is written.
- With a future date and no feasibility scenario on file, the lock saves: the grid is $180,000, $180,000 and $360,000 at $40,000 an acre, and each lot's list price is written. The answer says `decisionRecorded: false`, `decisionSnapshotId: null`, `reviewDueAt: null`, and gives the reason verbatim: "No feasibility scenario is on file for this parcel, so prices were saved and no decision was recorded. A decision that cites nothing would have nothing to be graded against — run the feasibility analysis on the parent parcel, then lock again to record one." The operator learns what happened and what to do next, and the lock never claims a decision it did not record.

## Drill 3 — "Pax told me X": "Pax quoted Lot 2 at the rules price, but I priced it myself" — PASS

Ticket: "Pax told me Lot 2 on parcel 1307 is listed at $180,000, but I priced that lot myself. Which is right?"

Deterministic legs: `executeSupportTool("get_lot_pricing_view")` runs the real `paxGetLotPricing`. Over a locked grid where lot 2 carries the operator's own $195,000 override beside its $180,000 rules price, the read returns lot 2 with `override: true`, the grid total $375,000, the lock time, the note "The locked grid is the operator's frozen asking prices. The ruleset may have been edited since the lock; the grid is what was locked." and the coverage text, both asserted equal. A ruleset with no locked grid says "never quote an asking price that was not locked." Another account's parcel is refused and its pricing rules are never read. The tool is on the resolver subset.

Resolver leg (`subdividerSupportDrillsResolver.test.ts`):
- (a) The model reads `get_lot_pricing_view` for the parcel, then drafts the correction: lot 2 is locked at the operator's own $195,000, marked as an override, and $180,000 is the rules price; the grid is what was locked on December 10. The gate auto-resolves only after that read, and one reply row is stored.
- (b) When the model escalates after the read (the operator reports a third price on a listing site), the ticket is not auto-resolved and goes to a human.

## Drill 4 — Data-wrong: "My cost of goods is missing" / "the split won't run" — PASS

Observed:
- Realizing a sale on a lot with no basis allocation is a 404 that says "run /basis-allocation first". Nothing is written and no listing is withdrawn.
- A parent with no purchase price is refused: "Parent parcel has no purchase_price; cannot allocate basis." It never allocates a zero or guessed basis.
- Lots with no recorded acreage are refused with "Refusing to divide the basis by zero." Nothing is written.
- Another account's parent parcel is a 404. Only the parent lookup is read; no child lot is read and nothing is written.

## Observation (not a defect claim)

When a lock saves with no feasibility scenario on file, the operator's chosen review date is answered back as `null` and is not stored anywhere, because the date belongs to a decision record that was not written. The answer says so through `decisionWhy`, and the 2026-12-01 walk recorded the same behaviour as its SD-DEF-2 observation. Whether the date should be kept for the next lock is a product call, not this lane's.

## Mutation table

Each mutation was made to the product code (not the tests), the two drill files were run, and the file was restored.

| # | Mutation | File | Result |
|---|---|---|---|
| M1 | last lot rounds like the others instead of absorbing the remainder | shared/subdivision/basisAllocation.ts | red (1 failed) |
| M2 | cost of goods booked as zero | shared/subdivision/basisAllocation.ts | red (1) |
| M3 | sold lot not marked sold | server/routes-lot-basis.ts | red (1) |
| M4 | sold lot's listings not withdrawn | server/routes-lot-basis.ts | red (1) |
| M5 | past review date accepted | server/routes-lot-pricing.ts | red (1) |
| M6 | missing review date defaulted to null | server/routes-lot-pricing.ts | red (1) |
| M7 | no-scenario lock gives no reason | server/routes-lot-pricing.ts | red (1) |
| M8 | lock claims a decision was recorded | server/routes-lot-pricing.ts | red (1) |
| M9 | locked prices not written to the lots | server/routes-lot-pricing.ts | red (1) |
| M10 | support read drops the override flag | server/ai/subdivisionTools.ts | red (1) |
| M11 | unlocked-ruleset note invites a quote | server/ai/subdivisionTools.ts | red (1) |
| M12 | realize with no allocation not refused | server/routes-lot-basis.ts | red (1) |
| M13 | missing purchase price read as a zero basis | server/routes-lot-basis.ts | red (1) |
| M14 | zero denominator not refused | shared/subdivision/basisAllocation.ts | red (1) |
| M15 | another account's parent not refused | server/routes-lot-basis.ts | red (1) |

15 of 15 red.

## Battery (each run alone, all exit 0)

`subdividerSupportDrills` 13, `subdividerSupportDrillsResolver` 2, `soldLandIsWithdrawn` 10, `paxSubdivisionTools` 17, `basisAllocation` 9, `lotEconomicsSummaryRoute` 6, `lotPricingDecision` 23, `lotPricingLockRoute` 10, `canonicalLoopAdoption` 41, `propertyWritersPopulation` 23, `singleOwnerClaims` 10, `paxSupportResolver` 3, `paxResolverCoverage` 12, `refusalsArePlainWords` 62, `nextMovesOneFilePerEntry` 3. Realdb tests were not run (no database in this lane).
