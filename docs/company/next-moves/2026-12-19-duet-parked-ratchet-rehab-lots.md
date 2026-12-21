## 2026-12-19 — Duet parked lane: ratchet slice in rehab, draws and subdivider routes

Fallback work (the parked engineering queue is open as PRs or blocked). No ledger item and no status claim.

Done:
- Removed 5 `as any` and 7 `: any` in server/routes-rehabs.ts, server/routes-construction-draws.ts and server/routes-subdivisions.ts. Type-only; behaviour identical.
- Lowered by measurement in the same commit: as-any 893 to 888, colon-any 1235 to 1228.
- tests/unit/parkedRawQueryReads.realdb.test.ts pins the five handlers and passes on both main and the branch; 9 of 9 product mutations go red.
- Built-but-unwired hunt over the 13 parked route files, flip and rehab services and the rehabs, parcels and flip client folders: nothing found. Record: docs/evidence/2026-12-19/parked-ratchet-rehab-subdivider.md.

- Second commit: lot pricing `pricingFacts` read, plan GeoJSON summary and the bid extractor's parse lose their casts (as-any 888 to 887, colon-any 1228 to 1226); two more real-database cases and tests/unit/bidEstimateExtractorParse.test.ts pin them; 7 of 7 mutations red.
- Found, not fixed: `subdivision_plans.total_road_feet` is an integer, so a plan with fractional road frontage answers 500 on create and on change. Needs a decision (round, or a numeric column) in its own PR.

- Third commit: `computeRollup` in routes-subdivisions takes the parent row's type (colon-any 1226 to 1225); a rollup case pins every metric; 3 of 3 mutations red.
- Found, not fixed: lint-reachability counts scripts/migrate.mjs SQL as production reads and writes, which hides two parked tables with no writer: `contractor_w9_documents` (fix_and_flip; no reader either) and `county_subdivision_timelines` (subdivider; read by the lot basis and county timeline routes, but nothing inserts rows). A lint fix would raise two baselines, so this is a report only. Decision for the founder or desk: lint change, allowlist, a writer, or retiring the tables. Nothing deleted. Detail in the evidence file.

Next:
- Queue check at the end of this slice: every parked (e) item has a draft or merged drill PR (#1503, #1506, #1508 to #1515); the six owed parked (b) items are in #1516; (c) and (a) stay blocked as below. The parked engineering queue is used up until one of those blocks lifts.
- Fallback check: after this PR, no `as any` or `: any` cast is left in server code that belongs only to a parked vertical. What remains nearby is core or shared (owner-finance underwriting defaults, deal underwriting, rentals) or a comment the pattern matches by accident (services/underwriting/measuredOpEx.ts line 8), so it is left alone. No ghost field, raw SQL, raw status or console call sits in parked server code. The wider unwired hunt over the commercial, mobile home, STR and multifamily underwriting routes and engines found nothing beyond the two tables above.
- Parked client components (parcels/subdivision-tab.tsx, parcels/subdivision-plan-editor.tsx) still hold 14 casts, but no ratchet counts client casts, so they are not ratchet work.

Blocked:
- BLOCKED: parked (c) Pax wiring for all nine open verticals (seven owed, two built but unproven) / the core precedent adds entries to scripts/resolver-dispositions.json, which another lane owns; it unblocks when that lane takes the entries or the file is released.
- BLOCKED: parked (a) Journey proof for multifamily, mobile home, creative finance and hybrid / it needs walks against staging, which this lane cannot run; it unblocks when a staging walk is scheduled.
