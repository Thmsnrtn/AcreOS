## 2026-12-21 — Buy-and-Hold B-1: the rent-roll sentence is a register line (Cure 1)

**What.** The onboarding data step for `buy_and_hold` says "…then bring in your rent roll — tenants, leases, and charges import together." The capability was cured and walked on staging (walk B-1, 2026-12-17, 74/74 PASS). But nothing registered the sentence, so the truth engine never checked it. This entry registers it, per the desk spec 7899197703 (unblocked 7899670368).

- **Walk record in the repo.** `docs/evidence/2026-12-17/walk-b1-rent-roll-import.md` comes byte-for-byte from the desk's walk branch `evidence-b1-walk-2026-12-17` (commit `4959389e`, blob `5ffc70905a…`, 9,693 bytes).
- **Register line.** It is anchored exactly on "bring in your rent roll — tenants, leases, and charges import together" (surface `inapp`). The claim reads: "Bring in your rent roll: units, tenants, leases and the current month's rent charge, where that month is owed in full, import together, previewed before anything is written; an impossible date or a lease that ends before it starts refuses the roll and names the row."
- **Backing source, "Bar (g) B-1".** It cites:
  - the walk record;
  - `server/routes-rent-roll-import.ts`: the `leaseDate` calendar refine, the ends-before-starts `superRefine`, and `planCurrentMonthCharge`;
  - `shared/rental/rentSchedule.ts` (`planRentCharges`);
  - the client caller `client/src/components/rentals/units-panel.tsx`;
  - `tests/unit/rentRollImportDates.realdb.test.ts`;
  - the pin.
- **Stated scope.**
  - The import creates units, tenants and leases. It seeds only the current month's charge, and only where that month is owed in full (no-partial-periods, founder ruling 2026-12-08).
  - It does not bring in charge history.
  - At most 200 rows per roll, read in a fixed column order.
  - An impossible date or an inverted range refuses the whole roll with a 422 that names the row, and nothing is written.
  - An occupied row with no tenant name is reported as skipped, never dropped silently.

**Pin.** `tests/unit/rentRollImportClaimRegistered.test.ts` (13 tests) follows the W-2 style:
- It parses the register as AST, with vacuity floors.
- The anchor must be rendered in the surface file's literals.
- Exactly one B-1 source must exist, citing the walk record, the route, the panel and the real-DB test, and every cited file must exist.
- The claim must verify against the B-1 source ALONE.
- Each behaviour must sit where the code puts it:
  - the calendar refine, and `isCalendarDate("2027-02-30")` is false;
  - both dates go through `leaseDate`, and the `superRefine` raises on `leaseEnd`;
  - preview and import each refuse with a 422 before their first database call;
  - the preview writes nothing;
  - the import uses one transaction, and its charge comes from `planCurrentMonthCharge` → `planRentCharges`;
  - the panel posts to `/rent-roll/import`.

**Proof (cloud-reported).**
- The pin passes 13/13.
- `npx tsx scripts/audit-public-claims.ts` exits 0, with 61 verified, 0 unverified, 0 structural failures, and the new line `[OK]`.
- The first run of the pin was honestly red: the source lacked the claim's tokens "previewed" and "impossible", so I rewrote the source to state them.
- Mutations on the governed code, all red, with files restored and confirmed with cmp:
  - M1: calendar refine removed
  - M2: inverted range passes
  - M3: import's 422 guard removed
  - M4: planner verdict ignored
  - M5: preview writes
  - M6: onboarding sentence drifts to "charge history"
  - M7: panel posts to preview instead of import
  - M8: source drops a claim token
  - M9: planner bypassed
- `npm run check` rc=0 (full, on this tree).

**Next.**
- Tier A audit (desk).
- The (g) re-grade of B-1 is the desk's act, not this PR's.
- OBS-1 from the walk is still a product call for the desk or founder: an imported lease whose term has ended reads `status: "active"`.
