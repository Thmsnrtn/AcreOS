## 2026-12-19 — Duet parked lane: ratchet slice in rehab, draws and subdivider routes

Fallback work (the parked engineering queue is open as PRs or blocked). No ledger item and no status claim.

Done:
- Removed 5 `as any` and 7 `: any` in server/routes-rehabs.ts, server/routes-construction-draws.ts and server/routes-subdivisions.ts. Type-only; behaviour identical.
- Lowered by measurement in the same commit: as-any 893 to 888, colon-any 1235 to 1228.
- tests/unit/parkedRawQueryReads.realdb.test.ts pins the five handlers and passes on both main and the branch; 9 of 9 product mutations go red.
- Built-but-unwired hunt over the 13 parked route files, flip and rehab services and the rehabs, parcels and flip client folders: nothing found. Record: docs/evidence/2026-12-19/parked-ratchet-rehab-subdivider.md.

Next:
- Further ratchet slices in parked code: routes-lot-pricing `(r.dd as any)` needs `pricingFacts` added to the due diligence type; `computeRollup(parent: any)` and `summarizeGeojson(gj: any)` need row and GeoJSON types.
- Widen the unwired hunt to the underwriting services for commercial, mobile home, STR and multifamily.

Blocked: none in this slice.
