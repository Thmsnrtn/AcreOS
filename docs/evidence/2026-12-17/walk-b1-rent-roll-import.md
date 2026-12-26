# Walk B-1 — rent-roll import, end-to-end on staging — 2026-12-17

**Seat:** disposable walk seat, dispatched from the main chat 2026-12-17 (~10:42 ET)
to close the B-1 (g)-proof gap named in `bar-ledger-regrade-2026-12-17.md`:
"Buy-and-Hold: B-1 rent-roll import path unwalked."
**Verdict: PASS — 74/74 checks.** The two product defects the 2026-12-08 claims
pass found on this path are **cured on current main and now proven cured on
staging** (malformed leg (b)/(c) below). No defect found by this walk. Two
observations recorded (OBS-1, OBS-2), neither a failure of the walked claims.

## Build walked — labeled exactly

- **Staging serves `05a195ff6737b813e371b27393f83c4419cf21b6`** — read from
  staging's own `GET /api/version` in-machine at walk time. Web machine
  `7815642c33e248` (acreos-staging, iad, started), image
  `registry.fly.io/acreos-staging:deployment-01MA27YS8HVNRAV6SQ3GXQJFB1`,
  release version 384 (Machines API read).
- **Current main is `8cf92e25864acb6acd15611fd5b8dd04238a1895`** (verified
  two ways at walk start: authenticated gh.py `branches/main` + `git ls-remote`,
  identical). Staging therefore lags main by exactly **one commit** (#1441).
- That one-commit delta touches **only** `docs/company/next-moves.md`,
  `scripts/ratchets/reachability.json`, `shared/schema/founder-intelligence.ts`,
  `shared/schema/support-desk.ts` (compare API `05a195ff...8cf92e258`,
  ahead_by 1, file list read first-hand) — **nothing in the rent-roll import
  path or its dependencies**.
- Byte-identity of the walked code: in-machine `git hash-object
  /app/server/routes-rent-roll-import.ts` = `133868a6fe700d52c16defe4a8baa9c916d871b4`,
  identical to the blob at both 05a195ff and 8cf92e258 (contents API). The cure
  strings (`is not a real calendar date`, the ends-before-starts refine,
  `planRentCharges`) are present in the deployed tree. **The flow walked is
  current main's flow.**

## Org and method

- **Fresh dedicated walk org 272**, persona `walk_b1_20261217_77bd8f`
  (first authenticated request auto-provisioned it; `POST
  /api/onboarding/provision {businessType:"buy_and_hold"}` returned
  `organizationUpdated=true`). No other seat's fixtures touched; no shared
  smoke org; synthetic data only; prod never touched. Per standing walk
  practice the org is left in place and named here.
- Method: the fleet's established pattern — a Node script executed inside the
  staging web machine (Fly Machines exec API) against `127.0.0.1:5000`,
  staging-only `E2E_TEST_AUTH_TOKEN` from the machine env (present, never read
  or printed) + persona cookie + CSRF jar, mirroring `tests/journey/drivers/
  staging.ts`. DB cross-checks via the app's own `pg` in a read-only
  transaction. Script + full run log: `~/workspace/scratch/walk-b1/walk-b1.mjs`,
  `walk-run-1.log` (in-machine copies removed after the run).
- The walk executes the repo's own harness legs
  (`tests/journey/specs/buy-and-hold.ts` @ 8cf92e258): `rent-roll-import` and
  `rent-roll-malformed`, with their exact payloads and expectations, plus a
  dated-rows probe of the charge-seeding semantics the route documents.
- Properties created: **1363** (import leg, APN `B1WALK-20261217-77bd8f-002`),
  **1364** (dated-rows probe, `-004`), **1365** (malformed leg, `-003`).
  Pre-census on the fresh org: occupancy rentable 0, tenants 0.

## Leg 1 — rent-roll import (spec leg `rent-roll-import`): PASS

The operator's pasted roll, posted exactly as the units panel posts it
(`parseRentRollPaste`'s four-column contract → `{state:"TX", units:[…]}`;
101 Rhea Synthetic $1,250 · 102 vacant $1,100 · 103 Omar Synthetic $975):

- **Preview** `POST /api/parcels/1363/rent-roll/preview` → **200**, NOI exact
  on every field: units 3, occupied 2, vacant 1, gross potential 332,500¢,
  collected 222,500¢, vacancy adjustment 110,000¢, op-ex 89,000¢ disclosed as
  **`rule_of_thumb`** (assumed 0.4 of collected, stated in the response),
  NOI 133,500¢/mo · 1,602,000¢/yr, cap rate null (no asking price on the
  property — not invented). **Preview writes nothing** (units on 1363 still 0).
- **Import** `POST …/rent-roll/import` → **201**, summary exact:
  createdUnits 3, existingUnits 0, createdTenants 2, createdLeases 2,
  existingLeases 0, createdCharges 2, vacantRows 1, skippedRowCount 0,
  rowsSubmitted 3 (counters sum to the payload — no silent drops).
- **Read-backs:** units 101/102/103 all present; **102 vacant with asking rent
  110,000¢** (`marketRentCents`), occupied 101/103 asking rent **null** (in-place
  rent never copied to asking); two active TX leases (101 @ 125,000¢, 103 @
  97,500¢); two tenants with `sourceChannel = rent_roll_import`;
  **occupancy for the property: 2 of 3** (rentable 3, occupied 2, vacant 1,
  vacant market rent 110,000¢).
- **Seeded charges (observed):** undated rows default the lease start to the
  walk day (2026-12-17); each imported lease carries exactly **one charge for
  2026-12-01** (due 2026-12-01) at full rent, paid 0, balance = amount
  (125,000¢ / 97,500¢).
- **Re-import of the identical roll → 201, creates nothing:** createdUnits 0,
  existingUnits 3, createdTenants 0, createdLeases 0, existingLeases 2,
  createdCharges 0; unit/lease counts stable afterwards. Tenancy-level
  idempotency proven live.

## Leg 2 — charge-seeding semantics, dated rows (probe): PASS

One import of four dated rows on property 1364 (current month 2026-12):
D1 full-month lease (2026-12-01 → 2027-05-15), D2 mid-month start
(2026-12-10 → 2027-06-15), D3 future start (2027-01-15 → 2027-12-15),
D4 already-ended term (2026-06-01 → 2026-11-30), each $1,000/mo.

- Import → **201**: createdUnits 4, createdTenants 4, createdLeases 4,
  **createdCharges 1, partialPeriodLeases 1, futureStartLeases 1,
  endedLeases 1**, skippedRowCount 0, rowsSubmitted 4 — every non-seeded lease
  counted with its reason, none silent.
- Per-lease ledgers: **D1 exactly 1 charge**; D2/D3/D4 exactly **0 charges**.
  This is the platform planner's no-partial-periods rule (founder ruling
  2026-12-08) operating as documented: no partial first month is invented,
  no charge is seeded for a lease that has not started or has ended.

## Leg 3 — malformed rows (spec leg `rent-roll-malformed`): PASS

Single-row imports on property 1365, state read after each:

- **(a) Non-numeric rent** (`rentCents: "twelve hundred"`) → **422
  VALIDATION_FAILED**, details verbatim: `[{"expected":"number","code":
  "invalid_type","received":"NaN","path":["units",0,"rentCents"],"message":
  "Invalid input: expected number, received NaN"}]`. Nothing written (0 units,
  0 leases).
- **(b) Impossible lease-end date `2027-02-30`** → **422 VALIDATION_FAILED**
  (NOT the 500 the 2026-12-08 pass recorded), details verbatim:
  `[{"code":"custom","path":["units",0,"leaseEnd"],"message":"is not a real
  calendar date"}]`. Nothing written. **Dec-8 defect 1: cured, proven on
  staging.**
- **(c) Lease ends before it starts** (start 2027-06-01, end 2026-01-01) →
  **422 VALIDATION_FAILED**, details verbatim: `[{"code":"custom","path":
  ["units",0,"leaseEnd"],"message":"ends (2026-01-01) before the lease starts
  (2027-06-01)"}]`. Nothing written. **Dec-8 defect 2: cured, proven on
  staging.**
- **(d) Occupied row with no tenant name** → **201**, the row flagged in
  `skippedRows` with reason `no_tenant_identity` and a plain-language message;
  createdUnits 1, createdTenants 0, createdLeases 0 — the unit is saved, no
  tenancy is fabricated, and the skip is reported, not silent.

## Org-level totals + DB cross-check: PASS

- `GET /api/rent-roll/occupancy` for org 272 at close: **8 rentable /
  6 occupied / 2 vacant** — exactly the walked fixtures (3 + 4 + 1 units;
  vacant = unit 102 + the nameless M4).
- Read-only DB cross-check (app's own `pg`): `rental_units` 8 ·
  `rental_leases` 6, all status `active` · `tenants` with
  `source_channel='rent_roll_import'` 6 · `rent_charges` 3, all in a single
  month, 2026-12-01 · spot values: unit 102 `market_rent_cents` = 110000,
  lease 101 `monthly_rent_cents` = 125000. API and DB agree everywhere.

## Observations (recorded, not walk failures)

- **OBS-1 — an already-ended imported lease reads `status: "active"`.** The
  D4 row (term ended 2026-11-30) was stored as an active lease and is counted
  in occupancy's occupied numerator (it is one of the 6). The import discloses
  the case in its own summary (`endedLeases: 1`) and seeds it no charge, and
  the route's documented semantics create the lease as given — but a landlord
  reading the rent roll sees an "active" lease whose term has ended. Whether
  imported ended-term leases should land with a derived status is a product
  call for the desk/founder, not something this walk grades.
- **OBS-2 — empty-org occupancy totals are null, not 0.** On the fresh org,
  `GET /api/rent-roll/occupancy` returned `rentableUnits: 0` with
  `occupiedUnits: null, vacantUnits: null`. Cosmetic; recorded as observed.

## What this discharges

B-1's claim ("…bring in your rent roll — tenants, leases, and charges import
together", `onboarding-verticals.json`, buy_and_hold) now rests on a walked
path: the import was exercised end-to-end on staging in the shape the product
actually accepts (units-panel paste contract → preview → import → read-backs →
re-import), the resulting units/tenants/leases/charges verified first-hand via
API and DB, malformed rows proven refused-or-flagged with nothing silently
stored, and the two 2026-12-08 defects proven cured in the served build.
The register line for B-1 and the (g) re-pass determination are the desk's
acts, not this seat's.
