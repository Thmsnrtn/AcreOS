# Parked-vertical ratchet slice: rehab, draws and subdivider raw-query reads

Date: 2026-12-19. Base: origin/main 9e8b74a. Three commits. Fallback work under the parked-verticals lane (no ledger item).

## What changed

Type-only cast removals in three parked-vertical route files. Behaviour is unchanged:

| File | Change |
|---|---|
| server/routes-rehabs.ts | `.then((r: any) => r.rows ?? [])` and two `(res: any)` twins lose their `: any`; two `(maxRow as any)?.m` reads become `maxRow?.m`; the flipper dashboard map loses `(r: any)`, with `id: r.id as string`; the two reduces lose `(s: number, r: any)` |
| server/routes-construction-draws.ts | POST /api/rehabs/:id/draws: `.then((res) => res.rows ?? [])` and `maxRow?.m` |
| server/routes-subdivisions.ts | /api/subdivider/dashboard: `parentRows.rows ?? []`, `parseFloat(String(p.purchase_price))`, `Number(stalledRows.rows?.[0]?.c ?? 0)` |

Measured with `node scripts/ratchet.mjs --measure`: as-any 893 to 888, colon-any 1235 to 1228. Both baselines lowered to the measured counts in the same commit. `node scripts/ratchet.mjs` exits 0.

## Proof that behaviour is identical

tests/unit/parkedRawQueryReads.realdb.test.ts drives the five handlers through their real routes against a real Postgres:

1. Line items get sequences 0 and 1; seeding `full_house_starter_scope` continues the sequence; PATCH /api/rehab-line-items/:id with two spends sums to the project's spent total.
2. The flipper dashboard returns the project's budget, spend, spent percent and a string id, and the totals match.
3. Draws get sequences 1, 2, 3.
4. The subdivider dashboard returns the exact rollup for one parent with three child lots (two sold, two stalled gates), and `{ hasData: false }` for an org with no parent.

The test passes 5 of 5 on the branch and 5 of 5 on main's product code (the three server files stashed back to main). That is the point: the casts went, the answers did not move.

## Mutation table

Each mutation edits the governed product line, not the test. Run against the new test with ACREOS_REAL_DATABASE_URL set.

| # | Mutation | Result |
|---|---|---|
| M1 | line-item sequence `+ 1` to `+ 2` | red (2 failed) |
| M2 | seed-template sequence `+ 1` to `+ 2` | red (2 failed) |
| M3 | project spent total not read from summed lines | red (2 failed) |
| M4 | dashboard project id taken from the name | red (1 failed) |
| M5 | dashboard spent total sums budgets | red (1 failed) |
| M6 | draw sequence `+ 1` to `+ 2` | red (1 failed) |
| M7 | parent basis `parseFloat` to `parseInt` (drops cents) | red (1 failed) |
| M8 | stalled-gate count reads row 1 | red (1 failed) |
| M9 | parents read drops its first row | red (1 failed) |

9 of 9 red.

## Second commit: lot pricing, plan summary, bid extractor

| File | Change |
|---|---|
| server/routes-lot-pricing.ts | loadChildFacts: `(r.dd as any) ?? {}` becomes `(r.dd ?? {}) as { pricingFacts?: Record<string, number \| string \| boolean> }`. `pricingFacts` is operator-typed JSON outside the column's declared type, so it is read through that narrow shape rather than `any` |
| server/routes-subdivision-plans.ts | `summarizeGeojson(gj: any)` takes `z.infer<typeof featureCollectionSchema>`, which is what both callers already pass |
| server/services/bidEstimateExtractor.ts | `let parsed: any` becomes a shape whose five fields are `unknown`; every read was already coerced |

Measured: as-any 888 to 887, colon-any 1228 to 1226. Baselines lowered in the same commit.

Tests: two more cases in tests/unit/parkedRawQueryReads.realdb.test.ts (the pricing preview reads a child's `pricingFacts.corner` and prices it +10%; a plan's lot count, road feet and acres come from its GeoJSON on create and on change), and tests/unit/bidEstimateExtractorParse.test.ts (3 cases pinning every field the extractor returns). All pass on the pre-change code and on the branch (10 of 10 both ways).

| # | Mutation | Result |
|---|---|---|
| M10 | lot pricing ignores pricingFacts | red (1 failed) |
| M11 | plan summary counts every feature as a lot | red (1 failed) |
| M12 | plan summary drops lot acres | red (1 failed) |
| M13 | plan summary drops road frontage | red (1 failed) |
| M14 | extractor confidence not clamped above 1 | red (1 failed) |
| M15 | extractor keeps non-string notes | red (2 failed) |
| M16 | extractor warnings not capped at ten | red (1 failed) |

7 of 7 red.

## Third commit: subdivision rollup

server/routes-subdivisions.ts `computeRollup(parent: any, ...)` takes `Pick<typeof properties.$inferSelect, "purchasePrice" | "sizeAcres">`, which is the row the route already loads. colon-any 1226 to 1225, lowered in the same commit.

Test: a new real-database case reads GET /api/parcels/:id/subdivision for a parent with basis $50,000.25 and three lots (one sold, one listed, one owned) and pins every metric. It passes on the pre-change code and on the branch.

| # | Mutation | Result |
|---|---|---|
| M17 | rollup basis drops cents (parseInt) | red (1 failed) |
| M18 | rollup parent acres not read | red (1 failed) |
| M19 | rollup breakeven ignores pending asks | red (1 failed) |

3 of 3 red.

## Finding, not fixed here

`subdivision_plans.total_road_feet` is an `integer` column, while `summarizeGeojson` sums `frontageFeet`, which the request schema accepts as any number. A plan with a fractional frontage (for example 120.5 feet) makes POST /api/parcels/:id/plans and PATCH /api/plans/:id answer 500, found while writing the test above. The test uses whole feet so it pins today's behaviour. The fix is a product decision (round the sum, or make the column numeric) and belongs in its own PR.

## Casts left in place, and why

- server/routes-bid-estimates.ts:377 pdf-parse `: any`: the library ships no types.

## Built-but-unwired hunt

Scope: the 13 parked-vertical route files (rehabs, construction-draws, subdivisions, subdivision-plans, lot-pricing, bid-estimates, commercial, mobile-home, str and multifamily underwriting, creative-finance decision, flip analyzer, flip decision), the parked services (flipUnderwriting, rehabEvents) and the client folders components/rehabs, components/parcels and components/flip.

- Every route file is mounted.
- Every `/api/...` route in those files has at least one caller in client/src, server/ai, server/services or tests. The least-referenced (one caller each) are all called from a client page: draws seed, lot pricing preview, rehab scope templates, parcel subdivision, parcel lots.
- No component in those client folders is unimported.
- No export in flipUnderwriting.ts or rehabEvents.ts is unreferenced.

Nothing to report as built but unwired in this scope. Nothing was deleted.

## Reachability finding: two parked tables with no writer, hidden from the lint

Method: a temporary copy of scripts/lint-reachability.mjs that left scripts/migrate.mjs out of its query roots, run once with `--report` and then deleted (git status clean afterwards). The real lint was not changed.

What it shows: lint-reachability counts the one-time SQL in scripts/migrate.mjs (for example the FK orphan cleanup `DELETE FROM ...` statements) as production reads and writes. With that file left out, four tables move onto the no-writer list; two of them are parked-vertical tables:

- `contractor_w9_documents` (fix_and_flip, defined in shared/schema/fix-and-flip.ts): no server, client or shared code reads or writes it, and no route or UI reaches it. Only the schema file and migration SQL name it.
- `county_subdivision_timelines` (subdivider): read by server/routes-lot-basis.ts (around line 411) and server/routes-county-timelines.ts (around line 62, plus the per-county and carry routes), but nothing in the repo inserts into it. Migration 0283 deletes the old persona seed rows, so on a fresh database the readers only ever see an empty table unless rows are entered by hand.

The other two (`wholesaler_state_rules`, core wholesale, and `cause_categories`) are outside this lane and are named only so the count adds up.

Not fixed here. Changing the lint to ignore migration SQL would raise the tables-no-writer baseline (52 to 56) and the tables-no-reader baseline (55 to 56), and baselines are never raised in this lane. Whether to change the lint, add allowlist entries, build a writer, or retire the tables is the founder's or the desk's call. Nothing was deleted.
