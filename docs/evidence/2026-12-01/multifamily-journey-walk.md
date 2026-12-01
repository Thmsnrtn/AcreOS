# Multifamily journey walk — 2026-12-01 first walk (in-repo evidence transcription)

> Transcribed verbatim by seat 6 (registry-vertical journey walks) from the COO walk record `hidden_files/journey-walk-multifamily-2026-11.md`. Run id MFWALK-20261201 · fresh dedicated org 160 · staging deploy v212 = main 956ee3055345ce3fb8ce1fcbd943b3be9ec1337a (the build walked). This file is the bar-(a) in-repo form of that walk record.

# Journey walk — Multifamily, FIRST-EVER end-to-end walk (gap-sheet item 4) — 2026-12-01

**Run id:** MFWALK-20261201 · **Walker:** seat-6 journey-walk lane (subagent),
Mon 2026-12-01, ~11:17 ET onward (in-machine timestamps 16:17Z onward).
**Scope:** promised-bar item (a) only — the 8-step walk script in
`step0-gap-sheets/multifamily.md` work item 4, walked on the live surfaces at
the current build. This record is journey proof for bar (a); it is **not**
promised-bar clearance (bars (b)–(h) are other lanes' work; (b) in
particular is blocked on the desk, see Leg 5).
**Deployed build walked:** staging serves main
`956ee3055345ce3fb8ce1fcbd943b3be9ec1337a` (Fly release **v212**) — deploy
gate verified first-hand by this lane BEFORE any walk step: authenticated
gh.py check-runs for that SHA read **Deploy to Staging (Fly.io) SUCCESS**
(15:19–15:23Z), **Reconcile staging schema SUCCESS**, **Health Check &
Smoke Test SUCCESS**; in-machine `GET /api/health` → 200 `degraded` (the
known redis-unconfigured steady state). Deployed-surface claims below were
also read from the deployed tree in-machine (`/app/server/…`), not from the
repo at another ref.
**Environment:** STAGING only (`acreos-staging`, machine `7815642c33e248`
pinned for all exec calls). Prod untouched. No code changed, no merges, no
lift PR. No real money (one operator rent-payment *record* via Pax — money
the landlord received on their own rails; AcreOS charged and holds
nothing), no real mail, no Stripe anything. All people are
`@example.test` fixtures.
**Method:** the established in-machine pattern (B&H / FF walks) — Fly
Machines exec API, Node scripts against the app at `127.0.0.1:5000`,
staging-only `E2E_TEST_AUTH_TOKEN` (value never read or printed) + persona
cookie `__session=e2e-persona-walkmultifamily20261201` + CSRF double-submit
jar; every persistence claim cross-checked in the staging DB via the app's
own `pg` (read-only SELECTs). Scripts:
`~/workspace/scratch/mf-walk-20261201/` (`phase0*.mjs` surface probes,
`phase1.mjs` activation, `phase2.mjs` property/import/expenses,
`phase3.mjs` T-12/occupancy/analytics/desk probes, `phase4a/4b.mjs` Pax,
`phase5.mjs` closing census; runner `run.py`).
**Staging discipline / provenance (the subdivider-lane hard lesson,
applied):** before the first mutating call, a read-only census read max
org id 158 platform-wide. The walk's own provisioning call then created
**org 160**, and the walk asserted provenance before every subsequent
mutation: org 160's `created_at` is `2026-12-01T16:17:59.197Z`, 0.1 s after
this run's start (16:17:59.094Z), and its pre-provision fixture census was
campaigns 0 / properties 0 / workflows 0. Every later phase re-asserted
`GET /api/organization` id == 160 before writing. No other org's data was
read for content, mutated, or deleted.

## Fixtures created (all in org 160, prefix MFWALK-20261201)

| Fixture | Id / detail |
|---|---|
| Organization "MFWALK-20261201 Multifamily LLC" (persona `landlord`, businessType `multifamily`) | org **160** (user `e2e_persona_walkmultifamily20261201`), created 2026-12-01T16:17:59.197Z |
| Sample seed (product's own, `seedSampleData: true`) | 2 leads, 1 property, 1 deal — sample property **1089** "2200 Park Ave", APN `SAMPLE-MF1-161`, status `prospect` |
| Walk property "412 MF Walk Ave", Austin TX, APN `MFWALK-20261201-001`, structureType `multifamily`, marketValue $850,000, purchasePrice $795,000 | property **1090** |
| Units via rent-roll import | 6: 1A / 1B / 2A / 2B / 3A / 3B |
| Tenants via import | 4 (Lopez 1A, Carter 1B, Nair 2A, Becker 3A), `@example.test` |
| Leases via import (all DB-verified `active`) | 1A $1,400.00 `7240e4c9…` · 1B $1,350.00 `34ac9848…` · 2A $1,500.00 `cd4b3144…` · 3A $1,600.00 `5ccb3392…`, all 2025-12-01 → 2026-11-30 |
| Rent charges seeded by import (Dec 2026) | 4, one per lease, at lease rent |
| Operating expenses entered (see Leg 3) | 7 operating rows totalling **$10,795.00** + 1 non-operating control row ($2,100.00 mortgage_interest) |
| Pax-recorded rent payment | `dadd29ae-af3c-4532-9fa5-25308794c137`, $1,400.00 ACH, lease 1A, ref `MFWALK-PAX-1400` |

Walk inputs for every hand-check below: in-place (collected) rent
**$5,850.00/mo** (1400+1350+1500+1600); gross potential **$8,850.00/mo**
(+ vacant asking 1450+1550); entered operating expenses $10,795.00 across
Jan/Mar/Jun/Aug/Sep/Nov 2026; building value $850,000.

## Leg 1 — Onboard as multifamily → finish `/rent-roll`; provisioning install; sample seed: **PASS** (with a bar-(d) finding, MF-DEF-2)

- Fresh persona `needsOnboarding: true` → `PATCH /api/organization` 200
  (created org 160, provenance above) → `POST /api/onboarding/provision
  {businessType:"multifamily"}` 200 → `PUT /api/me/persona
  {persona:"landlord", businessType:"multifamily"}` 200 →
  `POST /api/onboarding/complete {seedSampleData:true}` 200 →
  `needsOnboarding: false`; org re-read: `onboardingCompleted=true`,
  `onboardingData.businessType="multifamily"`. (Finish destination
  `/rent-roll` is the onboarding-verticals copy mapping, RW-P12 T-01 —
  code-side, adopted from the gap sheet; the API walk proves activation
  and provisioning, not the browser's redirect.)
- **MULTIFAMILY_TEMPLATES provisioning — INSTALLS, verified first-hand**
  (the gap sheet marked this UNVERIFIED): the provision response reads
  `provisioned: {campaigns: 2, tags: ["value-add","stabilized","Class A",
  "Class B","Class C","5-20 units","20-50 units","50+ units","heavy
  rehab"]}`, and the DB census agrees exactly — campaigns **79**
  "Off-Market Multifamily Acquisition" (direct_mail, draft) and **80**
  "Value-Add Opportunity Outreach" (email, draft), i.e. the template
  block's own two campaigns; the block's `noteSettings` are merged into
  org settings (`defaultInterestRate: 6`, `defaultTermMonths: 360`,
  `gracePeriodDays: 10`, `lateFeePercent: 5`). Workflows installed: **0**
  (the templates block carries no workflow templates — stated, not a
  defect claim).
- **Sample seed — yields NO units and NO expenses (MF-DEF-2):**
  `sampleData: {seeded: true, counts: {leads: 2, properties: 1, deals:
  1, notes: 0}}`. The seeded property 1089 has **0 rental_units, 0
  property_expenses, 0 tenants** (DB census), and its T-12 reads as a
  fully zero-filled 12-month grid (observed in full: every month
  income 0 / operating 0 / NOI 0). So a fresh multifamily org's sample
  building shows an **empty T-12 grid** — the flagship workspace reads
  $0 across the board until the operator imports a roll and enters
  expenses by hand.

## Leg 2 — Create a property with structureType multifamily: **PASS**

`POST /api/properties` → **201**, property **1090**; DB re-read confirms
`structure_type = "multifamily"`, `market_value = 850000`, status
`owned`. (First attempt discipline from the B&H walk applied:
`sizeAcres` sent as the string `"0.62"`.)

## Leg 3 — "T-12 build": rent-roll import + operating-expense entry: **PASS** (one defect in the import's own NOI snapshot — MF-DEF-1)

Honest shape, stated plainly per the gap sheet: **there is no seller-T-12
file import in the product.** The T-12 is built from (a) the seller rent
roll via the rent-roll import and (b) manual operating-expense entry.
Both halves walked:

- **Preview** `POST /api/parcels/1090/rent-roll/preview` → 200, and
  wrote nothing (DB unit count for the property stayed 0 after the
  preview — verified).
- **Import** `POST /api/parcels/1090/rent-roll/import` (same 6-row roll:
  4 occupied, 2 vacant with asking rents) → **201**:
  `createdUnits: 6, createdTenants: 4, createdLeases: 4,
  createdCharges: 4, vacantRows: 2, skippedRowCount: 0, rowsSubmitted:
  6` — counters sum exactly to the submitted rows; DB census agrees
  (6 units / 4 leases, all `active`, exact rents).
- **Expenses** `POST /api/properties/1090/expenses` ×8 → all 200, each
  row's server-derived `isOperating` correct (operating rows `true`;
  the mortgage_interest control row `false` — the flag is derived from
  category server-side, not accepted from the body). List re-read
  returns all 8. Entered operating rows: taxes $4,800.00 (2026-03-15),
  insurance $2,400.00 (2026-01-10), utilities $850.00 / $920.00 /
  $880.00 (Jun/Sep/Nov), repairs $360.00 (2026-08-20), management_fees
  $585.00 (2026-11-01) = **$10,795.00**; control: mortgage_interest
  $2,100.00 (2026-11-01, non-operating).
- **MF-DEF-1 (in this leg's own response):** the preview AND import NOI
  snapshot **double-subtracts vacancy**. Both returned
  `noiMonthlyCents: 51000` ($510.00) and `capRateAtAskingPct: 0.72` on
  this roll. Hand-check on the response's own labelled figures:
  collected $5,850.00 − vacancyAdj $3,000.00 − opEx $2,340.00 (the
  stated 40%-of-collected rule of thumb) = $510.00 — but collected rent
  already excludes the two vacant units, so the $3,000.00 vacancy
  adjustment (exactly gross potential − collected) is subtracted a
  second time. The collected-basis NOI on the route's own basis is
  $5,850.00 − $2,340.00 = **$3,510.00/mo** (cap at asking 4.96%, not
  0.72%). Full brief below.

## Leg 4 — T-12 grid read: **PASS** (exact on every cell hand-checked)

`GET /api/properties/1090/t12` → 200, `basis: "cash"`,
`windowStartMonth: "2026-01"`. Observed, and hand-checked against the
entered figures:

- **Exactly 12 month rows, zero-filled**: Feb/Apr/May/Jul/Oct/Dec are
  present rows of zeros, never omitted.
- **Operating-only NOI**: each month's `operatingExpenseCents` equals
  the entered operating rows for that month exactly (Jan 240000
  insurance · Mar 480000 taxes · Jun 85000 · Aug 36000 · Sep 92000 ·
  Nov **146500** = utilities 88000 + management 58500 — the $2,100.00
  mortgage_interest row incurred the same month is **excluded**), and
  `byCategoryCents` matches per category.
- **Totals**: operatingExpense **1079500** ($10,795.00 — the entered
  operating sum to the cent), income **0**, NOI **−1079500**.
- **Income axis is cash receipts, honestly**: income is $0 in every
  month at this point because no rent *payments* had been received/
  recorded yet — the grid's income is `rent_payments` by received
  month, not billed charges (the four Dec charges the import seeded do
  not appear as income). After the Pax leg recorded lease 1A's December
  payment (below), a re-read showed Dec income **140000**, Dec NOI
  **140000**, totals income 140000 / NOI **−939500** — the grid moves
  exactly with receipts, as designed.

## Leg 5 — Desk decision: **NOT WALKABLE on this build** (recorded, not substituted)

The multifamily underwriting desk (gap-sheet items 1–2; another seat's
in-flight build) is **not in deployed build 956ee305**. Evidence, three
ways: (1) authenticated GitHub contents API at
`956ee3055345ce3fb8ce1fcbd943b3be9ec1337a` —
`server/routes-multifamily-underwriting.ts` returns **404/absent**;
(2) the deployed tree in-machine — `ls /app/server` contains **no file
matching "multifamily"**, and the only "multifamily" string in the
deployed `routes.ts` is a comment about the property-expense ledger;
(3) live probes in org 160's context — `GET` and `POST
/api/multifamily/underwrite` → **404 NOT_FOUND**, and
`GET /api/properties/1090/underwriting-decision` → **404**.
Per the gap sheet's express rule, the generic scenarios route (whose
`engineId` comes from the request body) was **not** used and is not
credited as a desk decision. No decision, snapshot, or review date
exists for this walk — which is also why Leg 8 cannot be exercised.

## Leg 6 — Rent-roll occupancy: **PASS**

`GET /api/rent-roll/occupancy` → 200. Per-building snapshot for property
1090: `rentableUnits: 6, occupiedUnits: 4, vacantUnits: 2,
occupancyPct: 67, vacantMarketRentMonthlyCents: 300000,
vacantUnitsMissingMarketRent: 0, measurable: true` — every figure
matches the imported roll exactly (4 of 6 occupied; vacant asking
$1,450 + $1,550 = $3,000.00). The org-level rollup reads the same 6/4/2
(the sample prospect contributes no rentable stock).

## Leg 7 — Exit/refi-read: **PASS as scoped** — exit/refi-read = NOI/cap-rate re-read; no sale or refi surface exists

The only exit-shaped read in the product for a held multifamily building
is the analytics NOI/cap-rate re-read, walked exactly as that and
nothing more: `GET /api/properties/1090/analytics` → 200. Observed and
hand-checked against the walk's figures:

- `monthlyRentCollectedCents: 585000` ✓ (in-place leases) ·
  `monthlyRentPotentialCents: 885000` ✓
- Measured op-ex: `opExSource: "measured_expenses"`,
  `opExMeasuredRowCount: 7`, `opExTrailing12Cents: 1079500`,
  `opExMonthsCovered: 6`, `opExByCategoryCents` exact per category —
  the non-operating control row is excluded from every figure.
- `opExMonthlyCents: 89958` = round(1079500 / 12) ✓ ·
  `noiMonthlyCents: 495042` = 585000 − 89958 ✓ ·
  `noiAnnualCents: 5940504` = 495042 × 12 ✓
- **Cap rate hand-check: `capRatePct: 6.99`** = NOI $59,405.04 ÷ value
  $850,000 = 6.9888% → 6.99 ✓ (denominator is the property's stated
  market value).
- `dscr: null` — no DSCR figure is rendered on this read (debt service
  is not tracked and none was supplied). See the scoped-claim sweep
  below.
- Observation (not a defect brief): the same payload's `vacancyRate:
  0.9167` is the trailing-12 *months-billed* ratio (only Dec 2026 has
  charges on a building imported today → 1 − 1/12), which sits next to
  the honest physical occupancy of 67% in the embedded occupancy
  snapshot. The metric is internally defined (months with zero
  rent_charges), but on a newly imported building it reads as 91.67%
  vacancy; flagged here so a reader of this surface is not misled.

**No sale or refi surface exists for multifamily** — no leg of this
walk implies one; the journey's exit half is this re-read only, as the
gap sheet scoped it.

## Leg 8 — Today outcome prompt: **NOT EXERCISABLE on this build**

The outcome prompt compares a due decision's predicted figure against
the actual. No decision with a review date can exist for multifamily on
this build (Leg 5: no desk), and the engine that declares the vertical
produces neither `total_cost` nor `profit` for the prompt to compare
(gap-sheet gradeability trap, items 1–2 — the desk build's
precondition). Recorded as not exercisable, honestly; nothing was
substituted or rounded up.

## Pax leg (bar (c) exercise): **EXERCISED — read + record-change, both PASS with receipts**

Surface check first-hand at 956ee305: `server/ai/tools.ts` (105 tool
names) now includes the rental family — `get_rent_roll`,
`get_rental_leases`, `get_tenants`, `get_lease_ledger`,
`get_rental_underwriting_decision`, `record_rent_payment`,
`generate_scheduled_rent_charges` (implemented in
`server/ai/buyHoldTools.ts`). There is still **no T-12 tool and no
expense-record tool** (grep: `t12` 0 hits in tools.ts) — Pax cannot
read the T-12 grid or record an operating expense; the exercise below
uses the rent-roll read + the one record-change tool that exists.
Exercised inside org 160's fresh Free budget (3 turns):

- **T1 read — `get_rent_roll`: PASS.** Tool result `success: true`,
  carrying the RW-D coverage statement ("reads THIS account's rent
  roll only — 6 units on record, 6 shown…"). Data exact: occupancy
  66.7%, 4 occupied / 2 vacant (2B, 3B named), per-unit rents exact,
  total open balance 585000 (the four seeded Dec charges), overdue 0.
  Pax's spoken answer matched the tool data.
- **T2 record-change — `record_rent_payment`: PASS.** Recorded lease
  1A's December rent, $1,400.00 ACH received 2026-12-01 on the
  landlord's own rails, ref `MFWALK-PAX-1400` → `success: true`,
  payment `dadd29ae-af3c-4532-9fa5-25308794c137`, allocated 140000,
  unapplied 0, charge balance → 0, with the tool's own no-custody
  receipt ("AcreOS charged nothing and holds nothing").
- **T3 verification read — `get_lease_ledger`: PASS.** Lease 1A reads
  fully paid ($0 open, $0 overdue) with its own one-lease coverage
  statement.
- **Independent verification (not Pax's word):** DB — exactly one
  `rent_payments` row for org 160 (id/lease/amount/method/reference all
  exact); charge 1A `paid_cents 140000 / balance_cents 0`; API — the
  T-12 re-read moved exactly as a cash-basis grid should (Leg 4).

## Scoped-claim sweep (NOI-only; NO DSCR claim)

Surfaces walked: rent-roll preview/import responses, T-12 grid,
occupancy, analytics, Pax rent-roll/ledger answers. **No DSCR figure or
label was rendered to the operator on any of them** — analytics returns
`dscr: null` absent operator-supplied debt service, and the Pax rental
tools contain no `dscr` at all (grep of deployed `buyHoldTools.ts`: 0
hits). One claims-hygiene observation, carried from gap-sheet item 8
and re-verified at this build: the engine's label string
**"Operated asset (NOI, cap rate, DSCR)"** (`multifamilyNoi.ts:100` at
956ee305) is present in the deployed server bundle (`/app/dist/
index.cjs`, exact string ×2). It is the label a scenario list renders;
this walk did not observe it rendered on any operator surface (the
generic scenarios route was not exercised, per the no-substitution
rule), so it is recorded as an **observation / defect candidate for
the desk lane**, not as an observed claim: when the desk lands, the
label must not reach a customer surface while the scoped claim is
NOI-only.

## Defect briefs

### MF-DEF-1 — Rent-roll preview/import NOI double-subtracts vacancy (P1-4 class)
- **Severity:** material figure error on the acquisition-moment
  surface — the seller-roll preview/import is where an operator first
  sees NOI and cap rate for a building they are buying.
- **Evidence (this walk, build 956ee305):** roll of 6 units, 4
  occupied at $5,850.00/mo in place, 2 vacant asking $3,000.00/mo.
  Both `POST /api/parcels/1090/rent-roll/preview` and `/import`
  returned `collectedRentMonthlyCents: 585000`,
  `vacancyAdjMonthlyCents: 300000`, `opExpenseMonthlyCents: 234000`
  (labelled 40% of collected), `noiMonthlyCents: 51000`,
  `capRateAtAskingPct: 0.72`. Deployed code
  (`server/routes-rent-roll-import.ts`, `computeNoi`, lines 149–156):
  `vacancyAdj = grossPotential − collected` when no explicit rate is
  given, then `noiMonthly = collected − vacancyAdj − opex` — the
  vacant units' rent is removed twice (once by starting from
  collected, again as the adjustment). With an explicit `vacancyRate`
  the same shape persists (`vacancyAdj = GPR × rate`, still subtracted
  from collected rather than from GPR).
- **Correct figure on the route's own basis:** NOI $3,510.00/mo
  (585000 − 234000), cap at asking 4.96% — the response understates
  NOI by exactly the vacancy adjustment ($3,000.00/mo here, −85%).
- **Cure shape:** pick one basis and make the arithmetic match the
  labels — either `NOI = GPR − vacancyAdj − opEx` (EGI basis) or
  `NOI = collected − opEx` with `vacancyAdj` reported as information
  only; add a regression test on a partially vacant roll (and one
  with an explicit vacancyRate) pinning the snapshot's NOI/cap rate.
  The measured analytics/T-12 path is NOT affected (it computes
  collected − measured opEx via `shared/rental/noi.ts`; Legs 4/7
  hand-check clean) — the defect is local to the import snapshot.

### MF-DEF-2 — Multifamily sample seed yields an empty T-12 (no units, no expenses) (bar-(d) first-run)
- **Severity:** first-run shaping — a new multifamily org that loads
  sample data gets a flagship workspace (T-12 / rent roll) that reads
  $0 everywhere, so the first-value moment shows an empty grid.
- **Evidence (this walk):** seed counts `{leads: 2, properties: 1,
  deals: 1, notes: 0}`; seeded property 1089 DB census: 0
  `rental_units`, 0 `property_expenses`, 0 tenants; its T-12 is 12
  zero months (observed in full). The fixture's own description text
  promises "12 units… current NOI $62k" — none of that exists as data.
- **Cure shape:** extend the multifamily branch of the sample seeder
  (`server/services/onboarding/sampleSeeder.ts`, the `case
  "multifamily"` fixture set) with rental units + leases for the
  sample building and a spread of operating `property_expenses`
  across the trailing 12 months, so the seeded T-12 and rent roll
  render non-empty; assert in a seeder test that a multifamily seed
  yields units > 0 and expenses > 0.

## Closing census (org 160, DB)

properties 2 (1 sample + 1 walk) · units 6 · tenants 4 · leases 4 ·
charges 4 · expenses 8 · payments 1 · campaigns 2 — exactly the
fixtures this walk created, nothing else.

## Verdict

**Journey proof bar (a): the walkable legs are GREEN; two legs cannot
be walked on this build and are recorded as such, never rounded up.**
Leg 1 onboard + provisioning **PASS** (MULTIFAMILY_TEMPLATES installs —
campaigns, tags, noteSettings all verified in the DB; sample seed
yields an empty T-12 — MF-DEF-2) · Leg 2 property **PASS** · Leg 3
T-12 build **PASS** (preview writes nothing; import counters exact;
expenses stored with correct server-derived operating flags) with
**MF-DEF-1** filed against the import's own NOI snapshot · Leg 4 T-12
grid **PASS**, exact on every hand-checked cell, operating-only NOI,
non-operating control row excluded · Leg 5 desk decision **NOT
WALKABLE** on 956ee305 (desk absent — file, deployed tree, and live
probes all agree; no substitution made) · Leg 6 occupancy **PASS**,
exact · Leg 7 exit/refi-read **PASS as scoped** (NOI/cap-rate re-read
only; cap rate hand-checked 6.99% = $59,405.04 ÷ $850,000; no sale or
refi surface exists) · Leg 8 Today outcome prompt **NOT EXERCISABLE**
(no decision with a review date can exist until the desk lands).
Pax leg **EXERCISED, PASS** (rent-roll read + rent-payment
record-change + ledger re-read, all independently DB/API-verified; no
T-12 or expense tool exists yet). Scoped claim held throughout: NOI
underwriting only; no DSCR figure reached any walked surface (engine
label observation recorded above). **This is bar-(a) journey proof
with two legs honestly unwalkable — not promised-bar clearance.** The
journey goes green end-to-end when the multifamily desk (gap-sheet
items 1–2) lands and Legs 5 and 8 are re-walked on the build that
carries it.
