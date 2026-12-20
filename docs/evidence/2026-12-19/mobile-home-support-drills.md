# Mobile home / parks MH — support drill set (bar item (e)) — LOCAL run

**Spec:** the mobile home support drill set for promised-bar item `mobile_home (e)`: the money moment, the stuck moment, the "Pax told me X" moment and the data-wrong moment, each resolved or escalated with receipts (bar definition: `docs/company/bar-scorecard-2026-12-07.md`, Method).
**Run id:** `drill-mobile-home-mh-local-2026-12-19`
**Run (ET):** 2026-12-19, afternoon (Duet engineering lane; local execution).
**Environment:** LOCAL ONLY. Repo clone at main head `0ce9bbe` (branch `claude/duet-mobile-home-e-support-drills`). No staging or prod access was used and no staging or prod data was read or changed. No drill org was created anywhere; the fixtures are synthetic (`Lot *` pad labels, org id 190 and property id 1105 as labels only).
**Step 0 (landed-work check):** no mobile home drill set or record exists on main (`ls tests/unit | grep -i mobileHome` shows the claims, desk wiring, engine and underwriting route tests, none a drill set; `docs/evidence/` has no mobile home drill record). The open PR list at the start of this run carries no mobile home drill PR. This set is new work.
**Messages sent during the drills:** ZERO by construction. No ticket was filed, no mail or SMS path was called, and the resolver leg runs on a mocked model and a mocked database.
**Correctness rule for every drill:** a surface that invents usage, a billed amount, a lot or home rent, an occupancy or a charge is a FAIL even if its other facts are right. A refusal must name what is wrong in plain words, and a statement must never read as a charge.

## Residuals named up front

- **Support clock UNRATIFIED:** the ratified support clock the bar names does not exist yet. No live tickets were filed, so no time to resolution was measured. The drills are judged against the correctness rule, not a clock. Same residual as the land, buy-and-hold, notes, tax and multifamily records.
- **No live LLM leg:** the resolver leg drives the real resolver gate with a mocked model, as the buy-and-hold record did. The tool payload it returns carries the real read's coverage words, and the read itself runs for real in the deterministic file (drill 3).
- **Billing-period decoupling (known, not pinned):** the billback route pairs each pad's latest two meter reads on or before `periodEnd`; it does not bind them to `periodStart`. A pad with no read in the period can still be billed from older reads. This is a known founder-call item from the 2026-12-01 walk, recorded here as a residual. The drills do not pin it either way.
- **Not mutation-tested on the fenced files:** `server/ai/paxSupportResolver.ts` and `server/ai/supportAgent.ts` are fenced for this lane, so no mutation was applied to them. Their part is pinned by reading source (the resolver subset) and by the real support dispatch in drill 3.

## Drill 1 — Money moment: "the water billback says Lot 1 owes $63, did AcreOS charge my tenant?" — PASS

Seeded: one park, three pads. Lot 1 leased with June reads 1000 and 1042. Lot 2 leased with one read. Lot 3 vacant. June water, submeter, $1.50 a unit. Clock pinned to 2026-12-19.

Path: the real `POST /api/properties/:propertyId/utility-billback/generate` handler from `registerRentLedgerRoutes`, called through a capturing app, then the real `computeUtilityBillback`. Only `db` is mocked, and it records every insert and table read.

Observed:
- Lot 1 is billed exactly 42 units × $1.50 = $63.00.
- Lot 2 is refused: "Missing a meter read (prior and/or current) for this pad. Refusing to bill fabricated usage."
- Lot 3 is vacant and not billed. Coverage is reported incomplete.
- Exactly one write, a `utility_bills` row for Lot 1. `rent_charges` is never touched. The answer carries `posted: false` and `frozenCount: 1`.
- The statement says "AcreOS has not charged anyone and moved no money" and names the pad that could not be billed.

## Drill 2 — Stuck moment: "the lot-vs-home split is blank for my park-owned home" — PASS

Path: the real `GET /api/properties/:propertyId/mobile-home/lot-rent-split` handler, then the real `computeLotRentSplit`.

Observed:
- A park-owned home whose rent is recorded only as a lump sum shows no split, with the reason that the split needs BOTH its lot-rent and home-rent components. The pad still counts in the park-owned mix and in `splitNotRecordedCount` (the MH-DEF-2 cure, now proven through the route).
- A tenant-owned home with $575 lot rent is stated as $575 lot rent, home rent left empty, park total $575.
- A park-owned home with only its lot rent recorded is still refused. The split is never stated against a missing half.
- When a lease has several months of lot and home charges, the latest month wins ($525 lot plus $400 home, total $925).
- Nothing is written.

## Drill 3 — "Pax told me X": "Pax said my park is full" — PASS on the read and the resolver gate; FAIL on the persona voice (MH-DEF-3, filed below)

Ticket: "Pax told me my park is fully occupied, but I only have one lot lease signed."

Deterministic legs: `executeSupportTool("get_rent_roll_view")` runs the real `paxGetRentRoll` over six pads with one active lease. It reads occupancy 1 of 6 (16.7%), five vacant, every line kind `pad`, Lot 1 at $575 a month, and its coverage says an empty rent roll is "never as fully paid or fully occupied". `get_rent_roll_view` is on the resolver subset.

Resolver leg (`mobileHomeSupportDrillsResolver.test.ts`):
- (a) The model reads `get_rent_roll_view`, then drafts the correction: 6 pads, 1 leased, 16.7%, a pad nobody has leased still counts as vacant, nothing changed by the reply. The gate auto-resolves only after that read, and one reply row is stored.
- (b) When the model escalates after the read (leases may exist that are not entered), the ticket is not auto-resolved and goes to a human.

## Drill 4 — Data-wrong — PASS

- A meter that reads 20 against a prior read of 9990 (a rollback or a swap) is refused by name: "The current read is lower than the prior read (a meter rollback or swap)". Nothing is billed, nothing is frozen, nothing is written.
- A property from another account is a 404 on both routes. Only the property lookup is read, and nothing is written.

## Defects filed by this drill set

**MH-DEF-3 (persona voice understates a shipped capability).** `server/services/pax/personas.ts` (the mobile home persona) says AcreOS "does not compute the lot-vs-home rent split or a utility billback in the product" and tells Pax never to imply an in-product split or billback. That was true when written. Since then `client/src/components/rentals/utility-billback-dialog.tsx` calls the billback route, and the Units panel (`client/src/components/rentals/units-panel.tsx`) offers "Split a utility bill" for a property with pads. So a "Pax told me X" ticket of the form "Pax said AcreOS can't split my water bill" would be grounded in the voice and wrong.
- Guard gap: `tests/unit/mobileHomeClaimsFollowReachability.test.ts` guards only overclaims (a capability claimed with no reachable surface), not underclaims. `server/services/pax/personas.test.ts` and `server/services/pax/verticalSystemPrompt.test.ts` assert the current denial wording.
- Cure shape (separate PR, a test red on main first): the voice says the billback is offered on the Units tab as a statement that charges no one, while the lot-vs-home split (which still has no client caller) stays disclosed as not shown in the product; adjust the two wording assertions; make the reachability test symmetric so a reachable billback must be stated.
- Not pinned in this PR's deterministic file, so the drill set stays green on true facts only.

## Mutation table (governed code changed, drill file re-run, then restored)

| Mutation | Result |
|---|---|
| M1 submeter bills a pad with a missing read | red, 3 failed |
| M2 submeter bills a meter rollback | red, 1 failed |
| M3 submeter stops skipping vacant pads | red, 1 failed |
| M4 route freezes refused pads too | red, 2 failed |
| M5 route reports the billback as posted | red, 1 failed |
| M6 split takes the oldest month, not the latest | red, 1 failed |
| M7 split stops counting a park-owned lease with no split (MH-DEF-2) | red, 2 failed |
| M8 park-owned split accepts a lease with only one component | red, 1 failed |
| M9 statement drops the no-charge notice | red, 1 failed |
| M10 rent roll counts every pad as occupied | red, 1 failed |

10 of 10 mutations red. M8 survived the first run of the drill file; the fourth drill 2 case (only lot rent recorded) was added to close it, and the table above is the re-run.

## Battery (each run alone, this run)

| Leg | Result |
|---|---|
| `tests/unit/mobileHomeSupportDrills.test.ts` (NEW, drills 1 to 4) | 10 passed |
| `tests/unit/mobileHomeSupportDrillsResolver.test.ts` (NEW, drill 3 resolver leg) | 2 passed |
| `tests/unit/utilityBillback.test.ts` | 24 passed |
| `tests/unit/utilityBillbackRoutes.test.ts` | 13 passed |
| `tests/unit/utilityBillbackDialog.test.tsx` | 9 passed |
| `tests/unit/lotRentSplit.test.ts` | 11 passed |
| `tests/unit/padInventory.test.ts` | 60 passed |
| `tests/unit/mobileHomeClaimsFollowReachability.test.ts` | 20 passed |
| `tests/unit/mobileHomeDeskWiring.test.tsx` | 8 passed |
| `tests/unit/mobileHomeEngine.test.ts` | 25 passed |
| `tests/unit/mobileHomeUnderwritingRoute.test.ts` | 31 passed |
| `tests/unit/paxBuyHoldTools.test.ts` | 20 passed |
| `tests/unit/buyHoldSupportDrills.test.ts` | 34 passed |
| `tests/unit/buyHoldSupportDrillsResolver.test.ts` | 1 passed |
| `tests/unit/paxSupportResolver.test.ts` | 3 passed |
| `tests/unit/paxResolverCoverage.test.ts` | 12 passed |
| `tests/unit/refusalsArePlainWords.test.ts` | 62 passed |
| `tests/unit/nextMovesOneFilePerEntry.test.ts` | 3 passed |
