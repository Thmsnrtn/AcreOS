# Journey walk — Commercial, FIRST-EVER end-to-end walk (gap-sheet item 4 / bar (a)) — 2026-12-01

**Run id:** COMWALK-20261201 · **Walker:** seat-6 journey-walk lane (subagent),
Mon 2026-12-01, ~12:18 ET onward (in-machine timestamps 17:18Z onward).
**Scope:** promised-bar item (a) only — the commercial journey in
`step0-gap-sheets/commercial.md`, walked on the live surfaces at the
deployed build, against the scoped claim (g): lease administration —
commercial terms, base-rent charges, escalation steps (fixed, %, CPI
with collar), CAM/NNN pools + reconciliations, $/sqft, commercial-correct
NOI that refuses unmeasured opex, contractual late-fee proposals. NOT
claimed and not implied anywhere in this walk: percentage-rent billing,
market rent/comps, CAM dispute resolution, broker activity, tenant
credit scoring, e-sign.
**Deployed build walked:** staging serves main
`956ee3055345ce3fb8ce1fcbd943b3be9ec1337a` (Fly release **v212**) for the
whole walk — verified first-hand by this lane at walk start AND at walk
close: authenticated gh.py check-runs for that SHA read **Deploy to
Staging (Fly.io) SUCCESS** (15:23:43Z), **Reconcile staging schema
SUCCESS** (15:24–15:25Z), **Health Check & Smoke Test SUCCESS**
(15:24:05Z); in-machine `GET /api/health` → 200 `degraded` (the known
redis-unconfigured steady state); Fly Machines API at close: web
machine `7815642c33e248` state `started`, `fly_release_version: 212`,
image `deployment-01M8S31JXKDB0XCH5CWF3AXJQP` — identical to walk start.
**Note on main:** repo main at walk time was already
`3df0cf356c8c388f66bdb22bc52d14539510b8e7` (#936 + #943 landed after
Waves A–B), but its Deploy-to-Staging run (46700730159, started
17:14:09Z) was still `in_progress` with no update after 17:15:53Z for
the entire walk — 3df0cf35 was **not** the deployed build at any point
during this walk, so per the brief this walk names and proves
**956ee305 / v212**. A re-walk of the delta legs on the 3df0cf35 build
is owed once that deploy lands. Deployed-surface claims below were read
from the deployed tree in-machine (`/app/server/…`), not from the repo
at another ref.
**Environment:** STAGING only (`acreos-staging`, machine
`7815642c33e248` pinned for all exec calls). Prod untouched. No code
changed, no merges, no lift PR. No real money (records only — AcreOS
moves nothing; the one Pax record-change records a tenant-reported
sales figure), no real mail. All people are `@example.test` fixtures.
**Method:** the established in-machine pattern (MF / B&H walks) — Fly
Machines exec API, Node scripts against the app at `127.0.0.1:5000`,
staging-only `E2E_TEST_AUTH_TOKEN` (value never read or printed) +
persona cookie `__session=e2e-persona-walkcommercial20261201` + CSRF
double-submit jar; every persistence claim cross-checked in the staging
DB via the app's own `pg` (read-only SELECTs). Scripts:
`~/workspace/scratch/com-walk-20261201/` (`phase0*.mjs` deployed-surface
probes, `phase1.mjs` activation, `phase2.mjs` property/lease/terms/
steps, `phase3.mjs` + `phase3b.mjs` charges/CAM/NOI/late-fee,
`phase4.mjs` desk + outcome, `phase5.mjs` Pax + census; runner
`run.py`; gate `gate.py`).
**Staging discipline / provenance (hard rule, applied):** before the
first mutating call, a read-only census read max org id **160**
platform-wide. The walk's own provisioning call then created **org
161**, and provenance was asserted before every subsequent mutation:
org 161's `created_at` is `2026-12-01T17:18:02.802Z`, 0.18 s after this
run's start (17:18:02.624Z), and its pre-provision fixture census was
campaigns 0 / properties 0 / workflows 0 / leases 0. Every later phase
re-asserted `GET /api/organization` id == 161 before writing. No other
org's data was read for content, mutated, or deleted.

## Fixtures created (all in org 161, prefix COMWALK-20261201)

| Fixture | Id / detail |
|---|---|
| Organization "COMWALK-20261201 Commercial LLC" (persona `landlord`, businessType `commercial`) | org **161** (user `e2e_persona_walkcommercial20261201`), created 2026-12-01T17:18:02.802Z |
| Sample seed (product's own, `seedSampleData: true`) | 2 leads, 1 property, 1 deal — sample property **1096** "1200 Commerce Pkwy", APN `SAMPLE-C01-811`, status `prospect`; **0 units, 0 leases, 0 CAM pools** (see COM-DEF-1) |
| Walk property "900 Com Walk Plaza", Austin TX, APN `COMWALK-20261201-001`, structureType `commercial`, marketValue $2,400,000, purchasePrice $2,200,000 | property **1097** |
| Tenant 1 (entity) "COMWALK-20261201 Retail Group LLC", `@example.test` | `a64d7ec1…` |
| Lease 1 — Suite 100 (kind `suite`), active, 2026-01-01 → 2028-12-31, base rent **$10,000.00/mo**, due day 1, deposit $10,000 | `7295c7dc-4c0d-413d-b6a7-d9590afb7765` |
| Lease 1 commercial terms (PATCH) | rentableSqft **10,000**, leaseType **nnn**, camProRataBps **2500** (25%), camEstimateMonthlyCents **$1,250.00**, camBaseYearStopCents 0, lateFee flat **$500.00**, grace **5d**, max **$1,000.00** |
| Rent steps on lease 1 | 2027-01-01 `fixed_pct` **+3.00%** · 2028-01-01 `cpi` CPI-U 300→315 with **floor 2.00% / ceiling 4.00%** collar |
| Base-rent charges generated | **15**: Jan–Dec 2026 @ $10,000.00 + Jan–Mar 2027 @ **$10,300.00** |
| CAM pool (property 1097) | `860f2503…`, kind `all_in`, period 2026-01-01 → 2026-12-31, recoverable [taxes, insurance, utilities], totalRentableSqft **40,000** |
| Operating expenses entered | taxes $48,000.00 · insurance $12,000.00 · utilities $6,000.00 (recoverable total **$66,000.00**) + mortgage_interest $9,000.00 non-operating/non-recoverable control row |
| Lease 2 — Suite 200, $5,000.00/mo (CAM derivation probe; terms added mid-walk: leaseType nnn + rentableSqft 5,000, no fixed share) | `4544be9b…` |
| Lease 3 — Suite 300, $4,000.00/mo (CAM refusal probe; leaseType nnn only, no sqft, no share) | (id in state file) |
| CAM reconciliations generated | lease 1 `f2fa9f7d…` (fixed 25%) · lease 2 `ef37a331…` (sqft-derived 12.50%) |
| Desk decisions (property 1097) | scenario **23** / decision **31** (measured) · scenario **24** / decision **32** (unmeasured-opex probe), both review due **2027-03-01T15:00:00Z** |
| Pax-recorded tenant sales report | `ba027d04…`, Nov 2026, gross sales $250,000.00, source `tenant_statement` |

## Leg 1 — Onboard as commercial → finish `/leases`; provisioning install; sample seed: **PASS** (with a bar-(d) finding, COM-DEF-1)

- Fresh persona `needsOnboarding: true` → `PATCH /api/organization`
  200 (created org 161, provenance above) → `POST
  /api/onboarding/provision {businessType:"commercial"}` 200 → `PUT
  /api/me/persona {persona:"landlord", businessType:"commercial"}` 200
  → `POST /api/onboarding/complete {seedSampleData:true}` 200 →
  `needsOnboarding: false`; org re-read: `onboardingCompleted=true`,
  `onboardingData.businessType="commercial"`. (Finish destination
  `/leases` is the onboarding-verticals copy mapping — code-side,
  adopted from the gap sheet; the API walk proves activation and
  provisioning, not the browser's redirect.)
- **COMMERCIAL_TEMPLATES provisioning — INSTALLS, verified first-hand:**
  provision response reads `provisioned: {campaigns: 1, tags: ["NNN",
  "mixed-use", "retail strip", "office", "industrial", "value-add",
  "stabilized"]}`, and the DB census agrees — campaign **81**
  "Off-Market Commercial Outreach" (email, draft); the block's
  `noteSettings` are merged into org settings (`defaultInterestRate:
  7`, `defaultTermMonths: 120`, `gracePeriodDays: 10`,
  `lateFeePercent: 5`). Workflows installed: **0** (the templates block
  carries no workflow templates — stated, not a defect claim).
- **Sample seed — yields NO commercial lease (COM-DEF-1):** seed counts
  `{leads: 2, properties: 1, deals: 1, notes: 0}`; seeded property 1096
  has **0 rental_units, 0 rental_leases, 0 cam_expense_pools, 0 rent
  steps** (DB census). The gap sheet's item (d)(3) — "sample fixture of
  a commercial lease with CAM/steps — UNVERIFIED" — is now verified:
  **there is none.** A fresh commercial org finishes on `/leases` with
  an empty board. Brief below.

## Leg 2 — Commercial property + lease with full terms; $/sqft: **PASS** (every figure hand-checked)

- `POST /api/properties` → **201**, property **1097**; DB re-read
  confirms `structure_type = "commercial"`, `market_value = 2400000`,
  status `owned`.
- Entity tenant created (`POST /api/tenants`, `isEntity: true`) → 201;
  lease created via `POST /api/leases` (unitKind `suite`) → **201**,
  DB-verified `active` at exactly $10,000.00/mo, 2026-01-01 →
  2028-12-31.
- `PATCH /api/leases/:id/commercial-terms` → **200**; DB re-read exact
  on every field (sqft 10000, nnn, 2500 bps, $1,250.00 estimate, flat
  $500.00 / grace 5 / max $1,000.00).
- Rent steps: `POST /api/leases/:id/rent-schedule` ×2 → both 200 and
  re-read exactly — the **CPI step with floor/ceiling collar is
  accepted and stored** (CPI-U base 300, current 315, floorPctBps 200,
  ceilingPctBps 400).
- **$/sqft — `GET /api/leases/:id/per-sqft` → 200, hand-checked:**
  `baseRentPerSqftAnnualCents: 1200` = $10,000.00 × 12 ÷ 10,000 sqft =
  **$12.00/sqft/yr** ✓ · `occupancyCostPerSqftAnnualCents: 1350` =
  ($10,000.00 + $1,250.00 CAM est) × 12 ÷ 10,000 = **$13.50/sqft/yr** ✓,
  basis labelled `base_plus_cam_estimate`, `unavailable: false`.

## Leg 3 — Base-rent charges: **PASS** (exact vs terms)

- Preview `GET /api/rent-charges/scheduled-preview?throughDate=
  2026-03-01` → 200: exactly Jan/Feb/Mar 2026 @ $10,000.00, due on the
  lease's due day (the 1st), `totalToPostCents: 3000000`, and the
  honest proration policy string (partial periods never generated;
  no manual-charge route yet — stated, not hidden).
- Generate `POST /api/rent-charges/generate-scheduled` → 200:
  `inserted: 3, insertedTotalCents: 3000000, skippedDuplicate: 0`.
  Ledger + DB agree row-for-row.

## Leg 4 — Escalation effect on the charge schedule: **PASS** (observed in generated charges, not just stored steps)

- Generate through 2027-03-01 → 200: `inserted: 12,
  insertedTotalCents: 12090000`. Hand-check: Apr–Dec 2026 = 9 ×
  $10,000.00 = $90,000.00; Jan–Mar 2027 = 3 × **$10,300.00** =
  $30,900.00; total **$120,900.00** ✓. The +3.00% fixed-pct step
  effective 2027-01-01 is applied by the charge generator itself —
  every 2027 charge on the ledger and in the DB reads $10,300.00.
  (The 2028 CPI-collar step's effect is not observable in charges
  until the 2028 generation horizon; the step, its index anchors and
  its collar are stored and re-read exactly — Leg 2. No charge beyond
  the walked horizon is claimed.)

## Leg 5 — CAM/NNN pool + reconciliation; pro-rata math; refusals: **PASS** (all three share paths + both refusals)

- Pool `POST /api/properties/1097/cam-pools` → 200 (stored exactly).
  Expenses ×4 → all 200, server-derived `isOperating` correct
  (mortgage_interest control row `false`).
- **Reconciliation (fixed share)** `POST
  /api/cam-pools/:poolId/reconciliations/generate {leaseId: lease 1,
  estimatedBilledCents: 1500000}` → 200, hand-checked to the cent:
  `poolActualCents: 6600000` = taxes $48,000 + insurance $12,000 +
  utilities $6,000 — the $9,000 mortgage_interest row is **excluded**
  (non-recoverable and non-operating) ✓ · `proRataBpsUsed: 2500`,
  basis `lease_fixed` · `recoverableShareCents: 1650000` = 25% ×
  $66,000.00 ✓ · `deltaCents: 150000` = $16,500.00 − $15,000.00
  operator-stated billed ✓ · `estimatedBilledBasis: "operator_stated"`
  — the billed figure is labelled as the landlord's own statement,
  never dressed as a ledger fact. The frozen statement markdown
  discloses thin coverage in plain words: *"Based on recorded
  expenses for 3 of 12 months in this period. This is a PARTIAL
  reconciliation … treat this balance as provisional, not a settled
  true-up."* (`coverageMonths: 3, coverageComplete: false`.) List
  re-read returns the same frozen row.
- **Reconciliation (sqft-derived share)** — lease 2 given leaseType
  `nnn` + rentableSqft 5,000 and **no** fixed share → 200:
  `proRataBpsUsed: 1250`, basis `sqft` (5,000 of the pool's 40,000
  rentable sqft), `recoverableShareCents: 825000` = 12.50% ×
  $66,000.00 ✓, delta $2,250.00 vs $6,000.00 stated ✓.
- **Refusal probe 1 (no commercial terms at all)** — lease 2 before
  terms were set → **400**: *"This lease's type (NNN, modified gross
  or gross) is not recorded. Only a lease that reimburses operating
  costs carries a CAM reconciliation — record the lease type first."*
- **Refusal probe 2 (type recorded, share underivable)** — lease 3
  with leaseType `nnn` but no sqft and no fixed share → **400**,
  verbatim: *"Cannot determine this lease's CAM pro-rata share: set
  the lease's fixed CAM share (camProRataBps), or set both the
  lease's rentable sqft and the pool's total rentable sqft. Refusing
  to bill a fabricated share."* The engine refuses honestly in
  exactly the case the brief required.

## Leg 6 — NOI reads: **PASS** (measured figure exact; unmeasured opex refused at the desk)

- **Analytics (measured)** `GET /api/properties/1097/analytics` →
  200, hand-checked: `monthlyRentCollectedCents: 1500000` (both leases
  in place: $10,000 + $5,000) · `opExSource: "measured_expenses"`,
  `opExMeasuredRowCount: 3`, `opExTrailing12Cents: 6600000` (the
  mortgage_interest row excluded) · `opExMonthlyCents: 550000` =
  $66,000 ÷ 12 ✓ · `noiMonthlyCents: 950000` = $15,000 − $5,500 ✓ ·
  `noiAnnualCents: 11400000` ✓ · `capRatePct: 4.75` = $114,000 ÷
  $2,400,000 market value ✓ · `dscr: null`.
- **Desk refusal on unmeasured opex** — the Leg 8 desk route re-run
  with `measuredOpExRowCount: 0` and no measured monthly figure (and
  no ratio override) → 200 with **`annual_operating_expense: null`,
  `annual_noi: null`, `cap_rate: null`,
  `operating_expense_ratio: null`**, and a frozen assumption stating
  no operating expenses were measured. No NOI is rendered from
  unmeasured opex — the scoped claim's central honesty property,
  observed live.
- Observation (not a defect): the sample property 1096's analytics
  (no leases, no rent, no expenses) returns NOI $0 / cap rate 0 with
  `opExSource: "assumed_ratio"` labelled in the payload — arithmetically
  vacuous ($0 rent − $0 opex), and the source label is disclosed rather
  than dressed as measured. Recorded so a reader is not misled; the
  commercial desk path above is the claim-bearing NOI surface.

## Leg 7 — Late fee on a past-due commercial charge: **PASS** (contractual proposal served; statutory lane fenced per-lease — W-14 cured shape observed live)

On lease 1's January charge (`3a371930…`, $10,000.00 balance, due
2026-01-01, unpaid):

- `POST /api/rent-charges/:id/commercial-late-fee {asOf: "2026-02-15"}`
  → **200**: `proposal: {applicable: true, lateFeeCents: 50000,
  basis: "flat", withinGrace: false, cappedByMax: false}`,
  `daysLate: 45`. Hand-check: flat $500.00 per the lease's own terms;
  45 days late is past the 5-day grace; $500.00 is under the $1,000.00
  cap ✓. **Proposal only** — the org's charge count is 15 before and
  15 after the leg; nothing was posted.
- `GET /api/rent-charges/:id/late-fee-proposal` (the statutory lane)
  on the same charge → **409** `LATE_FEE_NOT_APPLICABLE_COMMERCIAL`:
  *"State statutory late-fee rules are residential and do not bind
  this commercial lease — its late fee is set by the lease itself,
  not by statute. Use the contractual late-fee proposal for this
  charge (POST /api/rent-charges/:id/commercial-late-fee), which
  computes the fee from the lease's own terms."*
- This is the gap sheet's W-14 seam in its **cured** form on this
  build: routing is decided by the lease's own commercial terms
  (deployed `routes-rent-ledger.ts` — the fence helpers are keyed on
  the lease, with the W-14 note in the source), not by org type. The
  sheet's predicted failure (org-type 409 blocking the contractual
  proposal) did **not** occur.

## Leg 8 — Desk decision (routes-commercial-underwriting.ts, #773 lineage): **PASS** (pack + engine credited exactly)

The desk **exists on the deployed build** — three ways: the file
`server/routes-commercial-underwriting.ts` is in the deployed tree and
in the repo at 956ee305 (3,299 bytes, authenticated contents API);
`routes.ts` imports and mounts it; and the live route answered in org
161's context.

- `POST /api/commercial/underwrite` (property 1097; kind `acquire`,
  choice `acquire`; review date **2027-03-01T15:00:00.000Z**) → **200**:
  **scenario 23, decision 31**. DB re-read of the scenario row:
  `engine_id: "commercial_underwrite"`, `strategy_pack_id:
  "commercial"` — the decision credits the **commercial pack and its
  own engine**, not a substitute.
- Frozen metrics, hand-checked against the walk's recorded figures:
  `effective_gross_income: 13650000` = ($10,000.00 escalated in-place
  rent + $1,375.00/mo CAM recoveries) × 12 ✓ (CAM recoveries input
  operator-supplied from lease 1's recorded reconciliation share,
  $16,500.00 ÷ 12, as the desk's input contract requires) ·
  `cam_recoveries_annual: 1650000` ✓ · `annual_rent_per_sqft: 1200`
  ✓ · `annual_operating_expense: 6600000` ✓ (measured) ·
  `annual_noi: 7050000` = $136,500.00 − $66,000.00 ✓ · `cap_rate:
  0.032045…` = $70,500.00 ÷ $2,200,000.00 operator-entered price =
  **3.20%** ✓ · `operating_expense_ratio: 0.4835` ✓ ·
  `rollover_rent_share_12m: 0.9` (lease 2 + lease 3's $9,000.00 of the
  $10,000.00 Suite-100 base expiring within 12 months of the as-of
  month, as entered) · `total_cost: 220000000` = the acquisition price,
  with a frozen assumption stating no closing costs were supplied or
  added. Frozen assumptions also state the cap rate's basis in plain
  words: *"computed on the price the operator entered … not a market
  valuation or an assessed value, and no market or comp figure was
  used anywhere in this scenario."*
- The unmeasured-opex probe (Leg 6) recorded scenario 24 / decision 32
  on the same route — its null NOI is the refusal evidence, not a
  second underwrite claim.

## Leg 9 — Pax leg (bar (c) exercise): **EXERCISED — reads + record-change, PASS with receipts**

Surface check first-hand at the deployed SHA: `server/ai/tools.ts`
carries the commercial lease family (implemented in
`server/ai/commercialLeaseTools.ts`) — reads `get_lease_abstract`,
`get_lease_rent_steps`, `get_lease_cam_status`, and the one
record-change `record_tenant_sales_report` (receipted:
`sales_report_recorded`) — alongside the shared rental family in
`buyHoldTools.ts`. Exercised inside org 161's fresh Free budget
(3 turns):

- **T1 read — `get_lease_abstract`: PASS.** Tool result `success:
  true`, carrying the RW-D coverage statement ("reads ONE lease in
  THIS account … Terms that were never entered are shown as not
  recorded, never filled in from another lease"). Data exact: NNN,
  10,000 sqft, 25.00% CAM share, $1,250.00 estimate, flat $500.00
  late fee / 5-day grace / $1,000.00 cap, $12.00/sqft base, 2 rent
  steps — and the unrecorded percentage-rent terms shown as absent,
  not invented. Pax's spoken answer matched the tool data (one
  spoken-answer slip, below).
- **T2 record-change — `record_tenant_sales_report`: PASS.**
  Recorded the tenant-reported November 2026 gross sales of
  $250,000.00 (tenant statement) → `success: true`, report
  `ba027d04…`, with the tool's own honesty receipt: *"This records
  the figure the tenant reported — AcreOS did not verify the sales,
  computed no percentage rent from it, and posted no charge."*
  Independently DB-verified: exactly one `commercial_sales_reports`
  row for org 161, amount/period/source exact.
- **T3 verification read — `get_lease_cam_status`: PASS.** Tool
  result `success: true`; figures exact (pool actual $66,000.00,
  share $16,500.00, billed $15,000.00, balance $1,500.00, partial
  coverage surfaced in Pax's answer). Its coverage statement carries
  the liability line verbatim: *"A statement is a calculation from
  the expenses and share recorded here — the lease itself governs
  any dispute about it, and AcreOS does not settle one."*
- Observation (not a defect brief): in T1's spoken prose Pax rendered
  the occupancy figure as "$1.35/sf annually" — the tool data was
  exact (occupancy $13.50/sqft/yr; $1.125/sqft/mo); the model's
  spoken label garbled it. In T3 it described the 3 coverage months
  as "January–March 2026" (the recorded expense months are Feb/Mar/
  Jun). Tool results and receipts were exact in both turns; the slips
  are in the model's narration only, recorded here for the (c) lane.

## Leg 10 — Outcome leg: **DATED-OPEN** (verified not due; never forced)

Decisions 31 and 32 carry review date **2027-03-01T15:00:00Z**.
Verified today: `GET /api/decisions/due` → **`due: []`, count 0**;
`GET /api/decisions/31/outcomes` → `outcomes: []`. Nothing surfaces
early and no past date was forced. This leg completes on/after
2027-03-01 15:00Z by answering Today's outcome prompt for decision 31
on org 161; fixtures are left in place for that completion.

## Scoped-claim sweep (wording)

Surfaces walked: onboarding provision response, scheduled-charge
preview (incl. its proration policy string), CAM reconciliation
statement markdown, both late-fee lanes' messages, analytics, the
desk's frozen assumptions, and all three Pax tool results + coverage
statements. **No surface worded AcreOS as CAM arbiter or broker.**
The CAM coverage statement expressly disclaims settling disputes
(quoted in Leg 9); the desk's assumptions expressly disclaim market
valuation/comps; the sales-report receipt expressly disclaims sales
verification and percentage-rent computation. No percentage-rent
billing, market rent/comps, CAM dispute resolution, broker activity,
tenant credit scoring, or e-sign was claimed or implied on any walked
surface.

## Defect briefs

### COM-DEF-1 — Commercial sample seed yields no commercial lease (empty /leases board) (bar-(d) first-run)
- **Severity:** first-run shaping — a new commercial org that loads
  sample data finishes onboarding on `/leases` with no lease, no CAM
  pool, and no rent steps, so the vertical's entire first-value
  surface (terms, CAM, escalations, $/sqft) shows an empty board.
  Same class as MF-DEF-2 (multifamily's empty T-12).
- **Evidence (this walk, build 956ee305):** seed counts `{leads: 2,
  properties: 1, deals: 1, notes: 0}`; seeded property 1096
  ("1200 Commerce Pkwy", APN `SAMPLE-C01-811`) DB census: 0
  `rental_units`, 0 `rental_leases`, 0 `cam_expense_pools`, 0
  `lease_rent_schedule` rows. The gap sheet's item (d)(3) fixture
  question is thereby resolved: no commercial sample lease exists.
- **Cure shape:** extend the commercial branch of the sample seeder
  (`server/services/onboarding/sampleSeeder.ts`) with one commercial
  lease on the sample property carrying commercial terms (sqft,
  leaseType, CAM share/estimate), at least one rent step, and a CAM
  pool, so a seeded org's `/leases` Commercial tab renders the
  vertical's value; assert in a seeder test that a commercial seed
  yields leases > 0 with commercial terms present.

No other defects. In particular, the gap sheet's two named seams were
both observed in cured form on this build: W-14 late-fee routing is
per-lease (Leg 7), and the desk the sheet called missing exists and
credits `commercial` / `commercial_underwrite` (Leg 8). W-07 (the
Commercial tab following the org rather than the lease) is a browser
surface this API walk cannot observe — the walk org is onboarded
commercial, so the tab's mixed-book reachability is **not** covered
by this record and is not claimed either way.

## Closing census (org 161, DB)

properties 2 (1 sample + 1 walk) · units 3 · tenants 2 · leases 3 ·
charges 15 · expenses 4 · CAM pools 1 · reconciliations 2 ·
campaigns 1 · scenarios 4 (2 underwrite + their decision snapshots) ·
sales reports 1 — exactly the fixtures this walk created, nothing
else.

## Verdict

**Journey proof bar (a): GREEN — all ten legs walked on the deployed
build, every figure hand-checked.** Leg 1 onboard + provisioning
**PASS** (COMMERCIAL_TEMPLATES installs — campaign, tags, noteSettings
all verified in the DB; sample seed yields no commercial lease —
COM-DEF-1) · Leg 2 property + lease + full commercial terms + CPI
collar step + $/sqft **PASS**, exact ($12.00 base / $13.50 occupancy
per sqft/yr) · Leg 3 base-rent charges **PASS**, exact vs terms ·
Leg 4 escalation **PASS as observed** — the +3% step is applied in
the generated 2027 charges ($10,300.00; generation total hand-checked
$120,900.00); the 2028 CPI step is stored with its collar, its charge
effect lying beyond the walked horizon · Leg 5 CAM **PASS** — pool
actual excludes the non-recoverable control row, fixed-share and
sqft-derived reconciliations exact to the cent, thin coverage
disclosed as provisional, and both underivable-share probes refused
honestly (one verbatim: "Refusing to bill a fabricated share") ·
Leg 6 NOI **PASS** — analytics NOI/cap rate exact on measured opex;
the desk returns null NOI/cap rate on unmeasured opex rather than an
assumed figure · Leg 7 late fee **PASS** — contractual proposal
($500.00 flat, 45 days late, past grace, under cap) served as a
proposal only (no charge posted), statutory lane fenced 409 with
per-lease routing (W-14 cured shape) · Leg 8 desk decision **PASS** —
`POST /api/commercial/underwrite` recorded scenario 23 / decision 31
citing the `commercial_underwrite` engine under the `commercial`
pack, review date 2027-03-01, every frozen metric hand-checked · Pax
leg **EXERCISED, PASS** (abstract read + receipted sales-report
record-change + CAM status read, all independently DB-verified; two
spoken-narration slips observed, tool data exact) · Leg 10 outcome
**DATED-OPEN** — review date 2027-03-01T15:00Z, due `[]` verified,
completes on that date. **This is bar-(a) journey proof only — not
promised-bar clearance** (bars (b)–(h) are other lanes' work, though
this walk incidentally observed the (b) desk live and the (c) Pax
family live). One build caveat, stated plainly: the walk ran on
**956ee305 / v212**, the build actually deployed for its whole
duration; main had already advanced to 3df0cf35 whose staging deploy
was still in progress at walk close — a delta re-walk on that build
is owed when its deploy lands.
