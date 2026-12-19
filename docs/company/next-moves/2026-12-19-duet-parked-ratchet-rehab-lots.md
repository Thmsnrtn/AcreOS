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

Next:
- The parked route files are now nearly free of casts; the remaining parked `any` is mostly in services and the pdf-parse import.
- Widen the unwired hunt to the underwriting services for commercial, mobile home, STR and multifamily.

Blocked: none in this slice.
