## 2026-12-20 — A failed comps lookup no longer costs ten cents

**Lane:** cloud. **Branch:** `claude/comps-charge-on-success-*`. **Draft PR**, never undrafted by me.

**What was wrong.** Both comps routes, `GET /api/properties/:id/comps` and `POST /api/comps/search`, recorded a `comps_query` usage row (ten cents) for any lookup that was not BYOK and not the residential seam. Neither route checked `result.success`.

`getComparableProperties` answers `success: false` with no comps in three cases:
- the platform has no Regrid key;
- Regrid refuses the radius search (402/403);
- the fetch throws.

Each of those charged the customer for an answer they never got.

**What changed.**
- `compsQueryIsBillable(result)` in `server/services/comps.ts` is the one rule. A lookup bills only when all three hold: it succeeded, it ran on the platform key, and it was not the residential seam.
- Both routes call it.
- An honest empty answer (Regrid 404, no parcels in the radius) still bills, because the query ran.

**Proof.**
- `tests/unit/compsChargesOnlyASuccessfulLookup.test.ts` drives both REAL routes, with the lookup stubbed and the predicate left real: 11/11 pass.
- Mutations 6/6 red: drop the success check, ignore BYOK, ignore residential, never bill, and restore the old condition in each route separately.
- Neighbours: 58 files, 970 tests pass.

**Not done (found in the same credit-refund audit; for later slices or Tom):**
- The mail flusher can leave a shipment in `sending` after a mid-flight throw, and nothing sweeps it up.
- Pax can charge on a placeholder reply.
- The single skip-trace route keeps the charge when the persist step throws.
- The creditPool overflow edge.

One further finding went to Tom privately and is not described here.
