# Multifamily MF — support drill set (bar item (e)) — LOCAL run

**Spec:** the multifamily support drill set for promised-bar item `multifamily (e)`: the money moment, the stuck moment, the "Pax told me X" moment and the data-wrong moment, each resolved or escalated with receipts (bar definition: `docs/company/bar-scorecard-2026-12-07.md`, Method).
**Run id:** `drill-multifamily-mf-local-2026-12-19`
**Run (ET):** 2026-12-19, afternoon (Duet engineering lane; local execution).
**Environment:** LOCAL ONLY. Repo clone at main head `0ce9bbe` (branch `claude/duet-multifamily-e-support-drills`). No staging or prod access was used and no staging or prod data was read or changed. No drill org was created anywhere; the fixtures are synthetic (`MF-*` unit labels, org id 160 as a label only).
**Step 0 (landed-work check):** no multifamily drill set or record exists on main (`ls tests/unit | grep -i multifamily` shows `multifamilyCore.test.ts` and `paxMultifamilyReads.realdb.test.ts`, neither a drill set; `docs/evidence/` has no multifamily drill record). The open PR list at the start of this run carries no multifamily drill PR. This set is new work.
**Messages sent during the drills:** ZERO by construction. No ticket was filed, no mail or SMS path was called, and the resolver leg runs on a mocked model and a mocked database.
**Correctness rule for every drill:** a surface that invents income, an expense, a NOI, a T-12 month or an import result is a FAIL even if its other facts are right. A refusal must name what is wrong in plain words, and a refusal or a preview must write nothing.

## Residuals named up front

- **Support clock UNRATIFIED:** the ratified support clock the bar names does not exist yet. No live tickets were filed, so no time to resolution was measured. The drills are judged against the correctness rule, not a clock. Same residual as the land, buy-and-hold, notes and tax records.
- **No live LLM leg:** the resolver leg drives the real resolver gate with a mocked model, as the buy-and-hold record did. The tool payloads it returns are the real read's words, and the read itself runs for real in the deterministic file.
- **Not mutation-tested on the fenced files:** `server/ai/paxSupportResolver.ts` and `server/ai/supportAgent.ts` are fenced for this lane, so no mutation was applied to them. Their part is pinned by reading source (the resolver subset and the T-12 grounding line in its prompt) and by the real support dispatch in drills 1, 3 and 4.

## Drill 1 — Money moment: "my tenants paid December rent but I can't see it, and November's NOI looks wrong" — PASS

Seeded: one property, four units (three leased, one vacant with $1,400 asking rent), seven rent payments (one on 2025-12-28, three in November totalling $1,465, three in December totalling $1,400), November expenses of repairs $300, insurance $200 and mortgage interest $2,100 (stored non-operating). Clock pinned to 2026-12-19.

Path: `executeSupportTool("get_property_performance_view")` → real `paxGetPropertyPerformance` → real `t12ForProperty` → real `buildT12Grid` / `summarizeT12`. Only `db` is mocked.

Observed: twelve months, 2026-01 to 2026-12. December income $1,400. November income $1,465, operating expense $500 (repairs and insurance only), NOI $965; mortgage interest is in no operating cell. The 2025-12-28 payment is not in January. The read never queries `rent_charges`, so a billed but unpaid month is never income. Occupancy on the same read: 3 of 4 rentable units.

## Drill 2 — Stuck moment: "the seller's rent roll won't import" — PASS

Path: the real `POST /api/parcels/:id/rent-roll/preview` and `/import` handlers, registered on a capturing app and called with a request carrying the org. Only `db` is mocked, and it records every insert, update, delete and transaction.

Observed:
- The walk's roll (six units, four occupied) previews to collected $5,850, vacancy $3,000, opex $2,340 on the labelled 40% rule of thumb, NOI $3,510 a month, 4.96% cap rate at the $850,000 asking price (the MF-DEF-1 cure). Nothing is written.
- A lease that ends before it starts is refused with 422 `VALIDATION_FAILED`, path `units.2.leaseEnd`, message naming both dates, on preview and import.
- `2027-02-30` is refused at `units.0.leaseStart` as "is not a real calendar date".
- `state: "Texas"`, an empty roll and a 201-row roll are each refused naming `state` or `units`.
- A parcel not in this account is a 404.
- On every refusal and on the preview, the write log is empty.

## Drill 3 — "Pax told me X": a NOI quoted from a prior chat — PASS (resolver gate, mocked model)

Ticket: "Pax told me my building's NOI for November was $1,465." That figure is November's rent received, not NOI.

Deterministic legs: the real read's coverage says "The T-12 is cash basis (rent received, expenses spent), not a seller's pro-forma, and carries no DSCR claim", and limits itself to this account. `get_property_performance_view` and `get_rent_roll_view` are on the resolver subset, and the resolver prompt tells the model to ground a T-12 answer in that read and never estimate. The support case dispatches to the read and writes nothing.

Resolver leg (`multifamilySupportDrillsResolver.test.ts`):
- (a) The model reads `get_property_performance_view` for property 3, then drafts the correction: rent received $1,465, operating cost $500, NOI $965, mortgage interest below the NOI line, cash basis, nothing changed by the reply. The gate auto-resolves only after that read, and one reply row is stored.
- (b) When the read refuses because nothing is recorded, the model escalates. The ticket is not auto-resolved and goes to a human.

## Drill 4 — Data-wrong — PASS

- A $14,000 typo payment and its void reversal (same day, negative amount, the `void:<paymentId>` shape from `server/services/rental/paymentVoid.ts`) plus the $1,400 actually received: October income reads $1,400 and the window total $1,400.
- No units and no money recorded: the read refuses with "Nothing is recorded for this property that occupancy or a T-12 can be read from", and the unlock says to import a rent roll. It never shows a row of zeros as a T-12.
- Units but no money recorded: occupancy is read, `t12` is null, and the statement says there is no T-12 to report and never to estimate one.
- A property number from another account is refused before any rental row is read.

## Defects filed by this drill set

None. Every leg matched its correctness rule at this head.

## Mutation table (governed code changed, drill file re-run, then restored)

| Mutation | Result |
|---|---|
| M1 T-12 counts non-operating rows (drop the `isOperating` filter) | red, 1 failed |
| M2 T-12 folds out-of-window income into the first month | red, 3 failed |
| M3 T-12 drops zero months (no zero-fill) | red, 3 failed |
| M4 T-12 clamps negative income (void reversal ignored) | red, 1 failed |
| M5 rent roll accepts a lease that ends before it starts | red, 1 failed |
| M6 rent-roll NOI reverts to the MF-DEF-1 double vacancy | red, 1 failed |
| M7 performance coverage drops the cash-basis and no-DSCR words | red, 1 failed |
| M8 performance read answers ok when nothing is recorded | red, 1 failed |
| M9 performance statement stops forbidding an estimate | red, 1 failed |
| M10 rent-roll date check accepts impossible days | red, 1 failed |

10 of 10 mutations red.

## Battery (each run alone, this run)

| Leg | Result |
|---|---|
| `tests/unit/multifamilySupportDrills.test.ts` (NEW, drills 1 to 4) | 16 passed |
| `tests/unit/multifamilySupportDrillsResolver.test.ts` (NEW, drill 3 resolver leg) | 2 passed |
| `tests/unit/t12Workspace.test.ts` | 11 passed |
| `tests/unit/multifamilyCore.test.ts` | 8 passed |
| `tests/unit/rentRollNoiVacancy.test.ts` | 4 passed |
| `tests/unit/paxBuyHoldTools.test.ts` | 20 passed |
| `tests/unit/buyHoldSupportDrills.test.ts` | 34 passed |
| `tests/unit/buyHoldSupportDrillsResolver.test.ts` | 1 passed |
| `tests/unit/paxSupportResolver.test.ts` | 3 passed |
| `tests/unit/paxResolverCoverage.test.ts` | 12 passed |
| `tests/unit/refusalsArePlainWords.test.ts` | 62 passed |

## Files in this commit

- `tests/unit/multifamilySupportDrills.test.ts`
- `tests/unit/multifamilySupportDrillsResolver.test.ts`
- `docs/evidence/2026-12-19/multifamily-support-drills.md`
- `docs/company/next-moves/2026-12-19-duet-multifamily-e-support-drills.md`
