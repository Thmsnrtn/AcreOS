## 2026-12-19 — Fix-and-flip support drill set for fix_and_flip (e) (Duet engineering lane, parked verticals)

**Done (draft PR, branch `claude/duet-fix-and-flip-e-support-drills`):**
- Targets ledger item `fix_and_flip (e)` (Support drills). Adds evidence only; it claims no status change. The desk grades.
- `tests/unit/fixAndFlipSupportDrills.realdb.test.ts`: drills 1 to 4 against a real database (the `rehabVarianceRoutes.realdb` and `rehabExitRealizedRoutes.realdb` pattern), through the real rehab, line-item, dashboard, holding-cost, realized, bid and change-order routes and the real support read `get_rehab_detail_view`. It runs where `ACREOS_REAL_DATABASE_URL` is set and skips elsewhere.
- `tests/unit/fixAndFlipSupportDrillsResolver.test.ts`: the "Pax told me X" resolver leg, a grounded "realized net $116,920.00 on $151,850.00 invested" answer and an escalation.
- Record: `docs/evidence/2026-12-19/fix-and-flip-support-drills.md`, with the mutation table (22 of 22 red on the second, complete run; the first run's one survivor, an equivalent mutant behind two calendar checks, is recorded there), the 23-file battery and `npm run check` exit 0.
- Precedent: the buy-and-hold set (`docs/evidence/2026-11-24/buy-hold-support-drills.md`), the two rehab realdb tests for the harness, and this lane's earlier (e) sets.
- No fenced file and no core-vertical file was edited. No product code changed.

**How it was proven locally:** a throwaway Postgres 16 on the lane's cloud machine, built from this repo with steps 1 and 2 of `scripts/ci/build-schema-from-repo.sh`. The existing rehab realdb tests pass on it, which is how the local database was checked before it was trusted.

**Observations for the desk (from reading the code; not changed):** `POST /api/rehabs/:id/bids` saves a bid without checking that the project or contractor belongs to the caller's account (the row lands under the caller's account and nobody else sees it), and no route writes a rehab's `actualListingDate` or `closedAt` (FF-OBS-2, carried from the walk). Both are candidates for a small fix in `server/routes-bid-estimates.ts` and `server/routes-rehabs.ts`; the desk decides.

**Not blocked:** `fix_and_flip (c)` is already PROVEN on the ledger, and (a) and (b) are PROVEN. This was the vertical's last engineering-provable item.

**Next:** with an (e) drill set now open or merged for all ten parked verticals, the lane moves to (a) Journey proof and (b) Code evidence, multifamily and mobile_home first (four OWED items each).
