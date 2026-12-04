# Developer journey walk — 2026-12-01 first walk (in-repo evidence transcription)

> Transcribed verbatim by seat 6 (registry-vertical journey walks) from the COO walk record `hidden_files/journey-walk-developer-2026-11.md`. Run id DEVWALK-20261201 · fresh dedicated org 159 · staging deploy v212 = main 956ee3055345ce3fb8ce1fcbd943b3be9ec1337a (the build walked). This file is the bar-(a) in-repo form of that walk record.

# Developer Journey Walk — FIRST-EVER walk, executed proof (2026-12-01)

**Lane:** journey-walk lane for seat 6 (registry-vertical journey walks, Wave B).
**Run id:** `DEVWALK-20261201`. **When:** Tue 2026-12-01 11:17–11:20 ET
(16:17–16:20Z). **Record author:** this lane, first-hand from its own staging
runs. Scripts + raw JSONL output: `~/workspace/scratch/dev-walk-20261201/`
(`census.mjs`, `dev-a.mjs`, `dev-b.mjs`, `dev-c.mjs`, `dev-d.mjs`,
`dev-probe.mjs`, `run.py`, `*-output.jsonl`, `tools-at-956ee305.ts`).

**Deployed build — verified by this lane before walking (proof sources
named):** main `956ee305`, staging deploy **v212**. Authenticated GitHub
check-runs for `956ee305` (gh.py route, this lane): 37 check-runs —
**Deploy to Staging (Fly.io) SUCCESS · Reconcile staging schema SUCCESS ·
Census SUCCESS · Health Check & Smoke Test SUCCESS**. In-machine
`GET /api/health` at walk open, mid-walk, and close: **200,
`overall: "degraded"`** — the known redis steady state.

**Method:** the established in-machine staging pattern (Fly Machines exec,
app `acreos-staging`, machine `7815642c33e248`, app `127.0.0.1:5000`, E2E
persona + cookie jar + CSRF double-submit, DB cross-checks via the app's own
`pg`, read-only SELECTs). E2E token read from the machine env in-machine,
never printed or carried off-machine. Staging only; no prod, no real money
(operator records only), no real mail.

**Org:** FRESH dedicated org **159** — "DEVWALK-20261201 Developer Co"
(persona `e2e-persona-walkdev20261201`, hyphens), picked from a read-only
census (max org id 158, 88 orgs, read in-machine before the walk).

**⚠ Provenance assert (org-18 lesson, applied):** before ANY mutating call,
the script asserted the org its first read created: id **159** (= census
max + 1), `created_at 2026-12-01T16:17:52.879Z` (age 0 min at assert), **0
properties, 0 leads**. Assert PASS, then mutations began. Every verdict
below is from org 159 only; no other org was read for content, mutated, or
deleted.

**Scoped claim (per the gap sheet, restated in the record):** developer is
the **entitlement-and-lots workspace** — permit/gate tracking, buildability
screen, lot pipeline, lot pricing, basis allocation, feasibility decision.
**There is NO construction step: no draws, no ground-up/vertical
construction, no budget-vs-actual build tracking, no lender draw
administration — none was walked because none exists in the claim.**
AcreOS tracks permits; it never files, certifies, or represents the operator
before a county/authority.

**Transport note (honest):** the first Part B exec call died with a Fly
Machines `RemoteDisconnected` before executing. A read-only probe proved
org 159 held only the Part A seed fixtures (no DEVWALK fixtures, 0
checklists/screens/snapshots), and Part B was then re-run cleanly once. No
duplicates resulted.

## Fixtures (org 159)

| Fixture | Id | Notes |
|---|---|---|
| Organization | 159 — "DEVWALK-20261201 Developer Co" | provisioned `developer`; persona `subdivider` (collapse — see Step 1) |
| Sample seed (from onboarding) | property 1088, leads 168/169, 1 deal | see Step 1 seed inspection |
| Provisioned campaigns | 77 "Land Acquisition for Development" (direct_mail, draft) · 78 "Lot Buyer Outreach" (email, draft) | DEVELOPER_TEMPLATES — Step 1 |
| Seller lead | 172 — "DEVWALK Seller One" | `@example.test` |
| Buyer lead | 173 — "DEVWALK Buyer One" | `@example.test`; buyer of lot 1 |
| Parent parcel | 1091 — APN `DEVWALK-20261201-parent-001` | 20 ac, Bastrop TX, purchase $400,000, assessed $520,000, market $600,000, status `owned` |
| Permit checklist | `59c94bde-232e-4e0b-a544-2d4439d4eab0` | template `tn_williamson_residential_subdivision_v1`, 14 gates |
| Screen runs | 10, 11, 12 | append-only `subdivision_screen_runs` |
| Plan | `fbaf4418-ee4b-43d2-8092-5eac65819706` — "DEVWALK Plan A — 4 lots" | drawn GeoJSON; ended `county_submitted` |
| Child lots | 1092–1095 (lots 1–4) | 4.5 ac each; APNs `…-LOT-1..4` |
| Pricing rules | `5c473ae3-cd56-4b90-9b2f-83f1c752993f` | fixed $40,000/acre |
| Scenarios | 19 (persisted, developer pack), 20 (decide-cited) | engine `subdivision_feasibility` |
| Decisions | snapshot 27 (`pursue`, desk, pack **developer**), snapshot 28 (`price`, lock, pack **subdivider**) | DB-verified — see Step 4 / DEV-DEF-1 |

## Leg-by-leg (numbering = gap-sheet developer item 4, steps 1–8)

### Step 1 — Onboard as developer → finish `/permits`; provisioning + seed: PASS
- PATCH org name → 200 (org 159). `POST /api/onboarding/provision
  {businessType:"developer"}` → 200. `POST /api/onboarding/complete
  {seedSampleData:true}` → 200, `completed: true`. Org reads back
  `onboardingCompleted: true`, `businessType: "developer"` (onboardingData).
  The developer onboarding entry's finish destination is `/permits`
  (gap-sheet (d), `onboarding-verticals.ts` — copy/finish read from the
  sheet; the API walk proves activation, not the browser finish route).
- **DEVELOPER_TEMPLATES provisioning — VERIFIED (the sheet marked this
  UNVERIFIED; this walk verifies it):** the provision response itself
  reports `provisioned: {campaigns: 2, tags: ["subdividable", "entitled",
  "zoned residential", "utilities available", "road access", "infill",
  "raw land", "plat approved"]}` — the exact 8 `DEVELOPER_TEMPLATES`
  defaultTags. DB cross-check: campaigns **77 "Land Acquisition for
  Development"** (direct_mail, draft) and **78 "Lot Buyer Outreach"**
  (email, draft) exist on org 159 — the exact two template campaigns, names
  and types matching the source constant at `956ee305`. `GET
  /api/campaigns` returns them. The shared developer/subdivider block
  installs when exercised. **Install verdict: YES.**
- **Persona note (observed exactly):** `PUT /api/me/persona
  {persona:"developer"}` → **422 VALIDATION_FAILED** — the persona enum is
  `land_investor, note_investor, note_originator, note_servicer,
  tax_delinquent, wholesaler, subdivider, fix_flipper, landlord`; there is
  no `developer` persona value. `PUT {persona:"subdivider"}` → 200, and the
  org's businessType stayed `developer`. This is the documented RW-P12
  persona collapse (developer rides the subdivider persona/surface),
  recorded as an observation, not a failure of this step.
- **Sample seed inspection (observed exactly):** complete-with-seed →
  `sampleData: {seeded: true, counts: {leads: 2, properties: 1, deals: 1,
  notes: 0}}`. The seed creates property 1088 (APN `SAMPLE-D01-131`, "Hwy
  290 Tract", status `prospect`), leads 168 "Margaret Ellis" and 169 "Tom
  Barrera", and 1 deal. **It creates no permit checklist, no gates, no
  lots, no project on the entitlement surface** — see DEV-DEF-2.

### Step 2 — Entitlement/permit: template set, gate update, stalled read: PASS
- Seller + buyer leads created (201). Parent parcel 1091 created 201,
  purchase price $400,000, status `owned`.
- `GET /api/permit-templates` → 200 (4 Tennessee templates +
  `generic_residential_subdivision_v1`; no Texas template — same coverage
  observation as the subdivider walks).
- `POST /api/parcels/1091/permits {templateKey:
  tn_williamson_residential_subdivision_v1}` → **201, checklist created with
  14 gates**. `GET /api/parcels/1091/permits` immediately after → 200, the
  checklist found, 14 gates, `completedCount: 0` (the SD-DEF-1
  create→read pair, healthy here).
- `PATCH /api/permit-gates/e3407671-… {status:"approved"}` → **200,
  `approved`** (gate 1). Readback: `completedCount: 1`, 1 approved in
  payload; DB cross-check `permit_gates` (org 159) = **1 `approved` / 13
  `not_started`** — payload and DB agree.
- **Stalled surface exercised for real:** gate 2 (`sketch_plan_review`)
  PATCHed to `in_review` with `expectedReturnAt: "2026-11-15"` (past) →
  200. `GET /api/permits/stalled` → 200, **`count: 1`**, listing exactly
  that gate (id `ce382417-…`, status `in_review`, expectedReturnAt
  2026-11-15, asOf 2026-12-01). Before that fixture existed the same read
  returned `count: 0` — the surface distinguishes both states. The
  subdivider dashboard later reported `stalledGates: 1`, agreeing.

### Step 3 — Buildability screen: PASS
`POST /api/parcels/1091/screen` (route `routes-subdivision-screen.ts`):
- **Run 10 (no facts stated):** 200, persisted. Headline verbatim: *"No
  kill trigger fired on the facts recorded — 7 of 7 triggers not
  determinable"* (all 7 named). Nothing rendered as passed that was not
  examined.
- **Run 11 (perc `fail` + sewer unavailable, cited fixture facts):** 200 —
  **2 triggers fired** (unperkable/septic-infeasible; no water or
  wastewater path), **5 of 7 not determinable**, headline states both
  halves.
- **Run 12 / yield:** `yield: {roadsRowFraction: 0.1, targetLotAcres: 4.5,
  minimumLot: {acres: 1, citation: …}}` → **high = 18 lots** ("net 18 ac ÷
  stated minimum lot 1 ac … whole lots", basis printed, citation carried);
  **low = refused** — *"not determinable: floodway, easement,
  unbuildable_slope — an unknown deduction has no honest upper bound, so
  the low end is refused."* Identical honesty behaviour to the subdivider
  walks, figure for figure.

### Step 4 — Desk decision with review date + critical-path read: PASS (credit recorded exactly — see below)
- Engine registry lists `subdivision_feasibility` (produces gross_sellout,
  project_cost_before_carry, margin_*, profit, irr, hold_months). Preview
  with the walk's figures (land 40,000,000¢; 4 lots; gross proceeds
  72,000,000¢; absorption 0.25/mo; septic) → 200: **gross_sellout
  72,000,000¢ exact**; every cost-dependent metric **null, not zero**, with
  labelled assumptions — the honest-null behaviour.
- **Scenario persist with the developer pack:** `POST /api/scenarios
  {…, strategyPackId:"developer"}` → **200, scenario 19 recorded with
  `strategyPackId: "developer"`** — the generic scenario path accepts a
  developer-credited scenario on this engine at this build.
- **Decision desk:** `POST /api/subdivision/decide {kind:"pursue",
  choice:"pursue", rationale, inputs, reviewDueAt:
  "2027-03-01T00:00:00.000Z"}` → **200, decisionId 27, scenarioId 20**.
  DB-verified snapshot 27: kind `pursue`, **`strategy_pack_id:
  "developer"`**, `review_due_at 2027-03-01`, scenarios cite the
  `subdivision_feasibility` run (gross_sellout 72,000,000¢ predicted), and
  the desk auto-cited the newest screen run (run 12) as derived assumptions
  (`screen_triggered_count 0`, `screen_not_determinable_count 7` — run 12
  is the yield run, whose facts were empty; exact, not an error).
- **Desk-credit observation (recorded exactly, not rounded):** the gap
  sheet (measured at `c12b6f64`) states the decide route fixes
  `strategyPackId: "subdivider"` as a literal, so a developer decision
  would credit subdivider. **At the current build `956ee305` that is not
  what this walk observed: the desk decision on this developer org
  recorded pack `developer`.** Whether the route now keys the pack on the
  org's business type or on another input was not determined by this lane
  (observed behaviour only). The credit split is real, however — the
  pricing-lock decision on the same org/parcel recorded pack `subdivider`
  (Step 6, snapshot 28). Filed as DEV-DEF-1.
- **Critical-path read-out:** `GET /api/subdivision/parcels/1091/desk` →
  200, keys `[property, latestScreenRun, decisions, pricingLocks,
  criticalPath]`; `criticalPath: {state: "withheld", reason: "The decision
  on record stated no timeline (p50 and p90), so there is nothing to
  measure elapsed time against. No timeline is assumed."}` — the walk's
  decide inputs stated no p50/p90 timeline, and the surface withholds
  rather than assuming one. The desk read model shows decision 27 and the
  pricing lock to this developer org.
- `GET /api/decisions/due` → `{due: [], count: 0}` — correct: the review
  date is future (see Step 8).

### Step 5 — Lot pipeline: subdivision + lots + plans + dashboard: PASS
- `POST /api/parcels/1091/plans` (draw-tool FeatureCollection: parent
  boundary, road centerline 1,200 ft, 4 lot polygons at 4.5 ac) → **201,
  lotCount 4, totalAcres "18", totalRoadFeet 1200** — server-side GeoJSON
  summary computed all three figures. `PATCH /api/plans/:id
  {status:"county_submitted"}` → 200, persisted.
- `POST /api/parcels/1091/lots {subdivisionPlanId, lots:[4 × 4.5 ac]}` →
  201, lots 1092–1095 with synthetic pre-recording APNs (`…-LOT-1..4`).
  Rollup `GET /api/parcels/1091/subdivision`: childCount 4,
  totalChildAcres 18, parentBasisCents 40,000,000.
- `GET /api/subdivider/dashboard` (the shared-surface dashboard; no
  developer-named dashboard route exists) exercised in Step 7 with the
  sale figures — hasData true, all figures exact.

### Step 6 — Pricing + basis + pro-forma: PASS
- `PUT pricing-rules {basePriceSource:"fixed_per_acre",
  fixedPerAcreCents: 4,000,000}` → 201. Preview → base $40,000/acre, grid
  **4 × 18,000,000¢ ($180,000)** — 4.5 ac × $40k, exact.
- **Lock contract (confirmed on this org):** a bare `POST
  …/pricing-rules/lock {}` → **422 VALIDATION_FAILED** — `reviewDueAt` is
  a required field (expected string, received undefined). With
  `reviewDueAt: "2027-03-01T00:00:00.000Z"` → **200**, `lockedAt
  2026-12-01T16:20:00.351Z`, `decisionRecorded: true`,
  `decisionSnapshotId: 28`; readback: every child's `listPrice` pushed to
  **"180000"**.
- **Snapshot 28 (DB-verified):** kind `price`, choice *"Lock asking prices
  on 4 lot(s) — $720,000.00 total"*, **`strategy_pack_id: "subdivider"`**,
  `review_due_at 2027-03-01`, scenarios cite the `subdivision_feasibility`
  run. So the lock decision is gradeable in shape (scenario-citing,
  review-dated) but credits the **subdivider** pack on a developer org —
  DEV-DEF-1.
- **Basis allocation:** `POST /api/parcels/1091/basis-allocation
  {method:"acreage"}` → 201, 4 allocations of exactly **10,000,000¢
  ($100,000) each, sum 40,000,000¢** — parent basis conserved to the cent.
- **Pro-forma:** `GET /api/parcels/1091/pro-forma?holdingCostMonthlyCents=
  50000` → gross proceeds 72,000,000¢, COGS 40,000,000¢, net margin before
  carry **32,000,000¢**; carry **refused, not assumed** (`timelineFound:
  false` — no Bastrop/TX county timeline seeded; same data-coverage
  observation as the subdivider walks).

### Step 7 — Sales: lot sale + realize-cogs + economics summary: PASS
- Buyer attached (`PATCH /api/lots/1092 {buyerId:173}` → 200), then
  `POST /api/lots/1092/realize-cogs {salePriceCents: 18,500,000,
  closingDate:"2026-12-01"}` → 200: **realizedCogsCents 10,000,000** (the
  lot's allocated basis, exact), realizedSalePriceCents 18,500,000.
- Rollup after sale: lot 1 `sold`; soldChildCount 1, **soldProceedsCents
  18,500,000**, remainingChildCount 3, remainingChildAcres 13.5,
  blendedCostPerRemainingAcreCents 1,592,593 (= (40,000,000−18,500,000) /
  13.5, exact), breakevenAtCurrentAskingCents **−32,500,000**,
  pipelineCounts `{sold: 1, owned: 3}`.
- `GET /api/lots/economics-summary` → `{plansCount: 1, lotsAllocated: 4,
  lotsSold: 1, basisAllocatedCents: 40,000,000,
  realizedSaleProceedsCents: 18,500,000, realizedCogsCents: 10,000,000}` —
  every figure exact.
- `GET /api/subdivider/dashboard` → `{hasData: true, parentCount: 1,
  totalChildLots: 4, soldChildLots: 1, totalParentBasisCents: 40,000,000,
  totalSoldProceedsCents: 18,500,000, recoveredPct: 46, stalledGates: 1}`
  — 18.5/40 = 46.25 → 46, exact; stalledGates agrees with Step 2. Re-read
  at walk close: identical.

### Step 8 — Today outcome prompt on the due decision: DATED-OPEN (as designed)
`GET /api/decisions/due` at walk close → `{due: [], count: 0}`. Both
recorded decisions (snapshots 27 and 28) carry review date **2027-03-01**,
which is in the future, and past review dates are refused by design — so
no outcome prompt can come due inside a one-day walk. **The step is left
dated-open, exactly: the outcome leg is structurally owed to the
dated-outcome loop when 2027-03-01 arrives; it is not forced, not faked,
and not counted as a failure of the loop walked today** (the FF-walk
precedent).

### Pax leg: NOT EXERCISED (bar-(c) finding, not a walk failure)
Grep evidence at current main `956ee305` (authenticated GitHub contents API
for `server/ai/tools.ts`, blob `ad4e88a54d27ea40c4208f7c097a8838e0fca1c1`,
fetched this run; copy at
`~/workspace/scratch/dev-walk-20261201/tools-at-956ee305.ts`): 105 unique
tool names; `grep -in "permit"` returns only two `permitted` scope-check
lines; "lot" matches only unrelated prose ("a lot"); **zero** hits for
plat/subdiv/feasib tools and no permit-gate, lot, subdivision-plan,
lot-pricing, basis, or entitlement tool exists. There is no
developer-relevant Pax surface to exercise — same finding as both
subdivider walks. Bar (c) remains missing work, not a walk failure.

## Defect briefs

### DEV-DEF-1 — Split decision credit on a developer org: the desk decision credits `developer`, the lot-pricing lock decision credits `subdivider` (evidence-credit seam)
**Severity:** medium — promised-bar (b) credit seam for this vertical; not
journey-blocking (both decisions record, cite a scenario, and carry a
review date), but a developer org's own decision history credits two
different packs, so developer's evidence tally undercounts its price
decisions and subdivider's overcounts them.
**Evidence (first-hand, this walk, DB-verified on org 159 / parcel 1091):**
snapshot **27** (`pursue`, from `POST /api/subdivision/decide`):
`strategy_pack_id = "developer"`, review 2027-03-01, scenarios cite
`subdivision_feasibility`. Snapshot **28** (`price`, from `POST
/api/parcels/1091/pricing-rules/lock` with the same review date):
`strategy_pack_id = "subdivider"`, review 2027-03-01, scenarios cite the
same engine run. Same org, same parcel, same operator session — two packs.
**Context:** the gap sheet's item 2 (developer pack on the existing desk,
two literal call sites) describes the desk half; whatever its current
state, the lock route (`routes-lot-pricing.ts`) still records the
subdivider literal for every org. The subdivider walks are unaffected
(there, `subdivider` is the correct credit).
**Cure shape:** the lock route picks its pack from the org's recorded
business type with a literal call site per pack (`"subdivider"` /
`"developer"`), mirroring the desk; regression test: a developer org's
lock records a `developer`-pack snapshot, a subdivider org's lock still
records `subdivider`. Re-walk Step 6 on the cured build.

### DEV-DEF-2 — Developer sample seed contains no entitlement project: a new developer's sample data never touches the vertical's core surface (first-run seam)
**Severity:** low — bar-(d) first-run shaping; not journey-blocking (the
real surfaces all work, Steps 2–7), but the sample a developer is handed
demonstrates none of what the vertical is for.
**Evidence (first-hand, this walk):** `POST /api/onboarding/complete
{seedSampleData:true}` on org 159 → `sampleData: {seeded: true, counts:
{leads: 2, properties: 1, deals: 1, notes: 0}}`; the seeded property is a
single `prospect` tract (1088, APN `SAMPLE-D01-131`, "Hwy 290 Tract").
No permit checklist, no gates, no plan, no lots were seeded — DB-verified
(org 159 held exactly the seed rows above before the walk's own fixtures
were created). The gap sheet's item 8 asks to "check the developer sample
seed shows a project with gates"; it does not.
**Cure shape:** extend the developer sample seed (the shared
developer/subdivider builder) with one sample project parcel carrying a
permit checklist with gates in mixed states (one approved, one in review
with an expected return), so the `/permits` finish destination lands on
populated data; keep the seed clearly sample-labelled. Re-check on the
cured build by re-running Step 1's seed inspection on a fresh org.

## Observations (not defects)
- **Persona collapse is total at the persona endpoint:** no `developer`
  persona value exists (422 with the full enum); the operator runs as
  persona `subdivider` while the org's businessType is `developer`
  (Step 1). Documented RW-P12 behaviour; a stranger onboarding as a
  developer who later edits their persona will find no "developer" choice
  — a copy/UX note for the (d) shaping work, not a walk failure.
- **Gate status vocabulary:** gate PATCH rejects `in_progress` (422) —
  the enum is `not_started, submitted, in_review, approved, rejected,
  on_hold, skipped`. The validation error names the full enum, so the
  surface is self-correcting; the stalled exercise used `in_review`.
- **Critical path withholds without a stated timeline:** the desk's
  critical-path output is `state: "withheld"` unless the decision states
  p50/p90 (Step 4). Correct honesty posture; a developer who wants
  critical-path tracking must state a timeline at decide time — worth
  surfacing in the panel copy (the reason string already says exactly
  this).
- Permit templates remain Tennessee-only (4) plus one generic template; a
  Texas operator gets no TX-specific gate set (carried from the subdivider
  walks).
- Pro-forma carry refuses without a county timeline and no Bastrop/TX
  timeline is seeded (`timelineFound: false`) — refusal correct; county
  timeline data coverage is the thin spot (carried).
- Feasibility's cost-dependent metrics stay null until cost lines are
  entered, with labelled assumptions — correct posture (carried).

## Not walked / not claimed
- **Construction:** no step exists (draws, ground-up, budget-vs-actual) —
  outside the scoped claim; stated, not walked.
- **Dated outcome grading:** structurally un-walkable same-day (Step 8).
- **Seller-financed lot sale (LOT → NOTE bridge):** not walked (cash sale
  via realize-cogs, as in the subdivider walks); remains unproven by this
  walk.
- **Finish-destination rendering:** activation is API-proven; the browser
  render of the `/permits` finish destination was not exercised by this
  in-machine lane.

## Stability protocol
Applied throughout (Tom's 2026-12-01 directive): this lane ran light
in-machine scripts only — no heavy leg was run, so the fleet heavy-leg
lock was never needed; the walk was seat 6's already-claimed Wave B item;
staging work was confined to the fresh dedicated org 159 behind the
provenance assert above; GitHub reads used the authenticated gh.py route
only; no Gmail use. One transport error (Fly exec `RemoteDisconnected`,
Part B's first attempt) — probed read-only, proven non-executing, re-run
once cleanly, and recorded above. No OOM kills or lock contention.

## Verdict

**GREEN end-to-end on the journey-proof bar — all 8 gap-sheet steps
executed on fresh org 159 at main 956ee305 (deploy v212), with Step 8
dated-open as designed.** The first-ever developer walk proves: activation
as `developer` with the shared **DEVELOPER_TEMPLATES block verified
installed** (2 campaigns by exact name/type + the exact 8 tags, in the
provision response and the DB) → permit set from a template (14 gates,
create→read healthy, gate approved, stalled surface proven in both states)
→ buildability screen (2 triggers fire / 5 honestly not determinable;
yield high 18 computed, low refused) → a gradeable pursue decision citing
scenario and screen, **credited to the developer pack at this build**,
with the critical path honestly withheld for want of a stated timeline →
drawn plan + 4 lots → pricing grid locked onto list prices (dated lock;
bare lock 422s for a review date) → basis conserved to the cent →
pro-forma landing the same figures with carry honestly refused → lot 1
sold ($185k, COGS $100k) → economics summary and dashboard (46% recovered,
1 stalled gate) agreeing to the figure. Two seam defects are filed:
**DEV-DEF-1** (the pricing-lock decision still credits `subdivider` on a
developer org — the desk/lock credit split) and **DEV-DEF-2** (the sample
seed contains no gated project). The Pax leg remains NOT EXERCISED: no
permit/lot tool surface exists at this build (grep evidence above). No
lift PR is filed by this lane; this is **journey proof — bar (a) — only**,
not promised-bar clearance.
