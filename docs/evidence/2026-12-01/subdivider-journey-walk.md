# Subdivider journey walk — 2026-12-01 re-walk (in-repo evidence transcription)

> Transcribed verbatim by seat 6 (registry-vertical journey walks) from the COO walk record `hidden_files/journey-walk-subdivider-2026-11.md`, section "2026-12-01 RE-WALK (seat 6)". Run id SDWALK-20261201 · fresh dedicated org 157 · staging deploy v212 = main 956ee3055345ce3fb8ce1fcbd943b3be9ec1337a. This file is the bar-(a) in-repo form of that walk record.

## 2026-12-01 RE-WALK (seat 6) — 11/11 GREEN on a fresh org at main 956ee305

**Lane:** journey-walk lane for seat 6 (registry-vertical journey walks, Wave A).
**Run id:** `SDWALK-20261201`. **When:** Tue 2026-12-01 11:12–11:15 ET
(16:12–16:15Z). **Record author:** this lane, first-hand from its own staging
runs. Scripts + raw JSONL output:
`~/workspace/scratch/subdiv-walk-20261201/` (`census.mjs`, `sdw-a.mjs`,
`sdw-b.mjs`, `sdw-c.mjs`, `sdw-probe-org.mjs`, `run.py`, `*-output.jsonl`).

**Deployed build — verified by this lane before walking (proof sources
named):** main `956ee305`, staging deploy **v212**. Authenticated GitHub
check-runs for `956ee305` (gh.py route, this lane): 37 check-runs —
**Deploy to Staging (Fly.io) SUCCESS · Reconcile staging schema SUCCESS ·
Census SUCCESS · Health Check & Smoke Test SUCCESS**. Served bundle
`index-BbbvZZtp.js` verified by seat 2 (coordinator record). In-machine
`GET /api/health` at walk open and close: **200, `overall: "degraded"`** —
the known redis steady state.

**Method:** same in-machine pattern as the 2026-11-20 walk (Fly Machines exec,
app `acreos-staging`, machine `7815642c33e248`, app `127.0.0.1:5000`, E2E
persona + cookie jar + CSRF double-submit, DB cross-checks via the app's own
`pg`, read-only SELECTs). E2E token read from the machine env in-machine,
never printed or carried off-machine. Staging only; no prod, no real money
(operator records only), no real mail.

**Org:** FRESH dedicated org **157** — "SDWALK-20261201 Subdivider Co"
(persona `e2e-persona-walksubdiv20261201`), picked from a read-only census
(max org id 156, 86 orgs, read in-machine before the walk). Every fixture
carries the `SDWALK-20261201` prefix.

**⚠ Lane error, owned (org 18):** this lane's first attempt mistyped the
persona cookie with underscores (`e2e_persona_…` instead of the prior walk's
`e2e-persona-…`), which resolved to a PRE-EXISTING shared org **18** (created
2026-10-20; sample fixtures seeded 2026-11-06). Legs 1–7 were executed there
before a provenance check (org `created_at` + fixture census) caught it: org
18's org record was renamed/persona-set/onboarding-completed by this lane,
and SDWALK fixtures were created in it (properties 1075–1079, leads 160/161,
screen runs 4–6, one plan, pricing rules + one lock). **No pre-existing org-18
fixture was mutated or deleted**, and no other org (127 included) was touched
at all. The walk was then re-run cleanly from scratch on fresh org 157 with
the correct persona; **every verdict below is from org 157 only.** Org 18 was
left as-is (no deletion — never-list; its original org name is unknown to
this lane) and is flagged to the coordinator for disposition.

### Fixtures (org 157)

| Fixture | Id | Notes |
|---|---|---|
| Organization | 157 — "SDWALK-20261201 Subdivider Co" | provisioned `subdivider`; persona `subdivider` |
| Seller lead | 162 — "SDWALK Seller One" | `@example.test` |
| Buyer lead | 163 — "SDWALK Buyer One" | `@example.test`; buyer of lot 1 |
| Parent parcel | 1080 — APN `SDWALK-20261201-parent-001` | 20 ac, Bastrop TX, purchase $400,000, assessed $520,000, market $600,000, status `owned` |
| Plan | `3f07d035-6440-4bcf-ae2e-0201c09e2b59` — "SDWALK Plan A — 4 lots" | drawn GeoJSON; ended `county_submitted` |
| Child lots | 1081–1084 (lots 1–4) | 4.5 ac each; APNs `…-LOT-1..4` |
| Screen runs | 7, 8, 9 | append-only `subdivision_screen_runs` |
| Pricing rules | `0e22744d-ae60-4bd5-8ae5-a842393fb2fc` | fixed $40,000/acre |
| Permit checklist | `95b8938c-0a6f-4da0-9cf1-758238caf4ff` | template `tn_williamson_residential_subdivision_v1`, 14 gates (FRESH — this walk) |
| Scenarios | 16 (persisted), 17 (decide-cited) | engine `subdivision_feasibility` |
| Decisions | snapshot 23 (`pursue`, desk), snapshot 24 (`price`, re-lock) | `decision_snapshots`, DB-verified |

### Leg-by-leg (numbering follows the 2026-11-20 walk)

### Leg 1 — Org activation as subdivider: PASS
PATCH org name → 200 (org 157); `POST /api/onboarding/provision
{businessType:"subdivider"}` → 200, `organizationUpdated: true`;
`PUT /api/me/persona {persona:"subdivider"}` → 200; onboarding complete →
200; org reads back `onboardingCompleted: true`, `businessType: "subdivider"`.

### Leg 2 — Acquire / identify a parent parcel: PASS
Seller + buyer leads created (201). Parent parcel 1080 created 201,
purchase price $400,000, status `owned`.

### Leg 3 — Buildability screen + yield: PASS
- **Run 7 (no facts stated):** 200. Headline verbatim: *"No kill trigger
  fired on the facts recorded — 7 of 7 triggers not determinable"* (all 7
  named). Same honesty behaviour as the prior walk.
- **Run 8 (perc `fail` + sewer unavailable, cited fixture facts):** 200 —
  **2 triggers fired** (unperkable/septic-infeasible; no water or wastewater
  path), **5 of 7 not determinable**, headline states both halves.
- **Run 9 / yield:** `yield: {roadsRowFraction: 0.1, targetLotAcres: 4.5,
  minimumLot: {acres: 1, citation: …}}` → **high = 18 lots** ("net 18 ac ÷
  stated minimum lot 1 ac … whole lots", basis printed, citation carried);
  **low = refused** — *"not determinable: floodway, easement,
  unbuildable_slope — an unknown deduction has no honest upper bound, so the
  low end is refused."* Identical to the prior walk, figure for figure.

### Leg 4 — Subdivision plan with drawn geometry: PASS
`POST /api/parcels/1080/plans` (same draw-tool FeatureCollection shape) →
**201, lotCount 4, totalAcres "18", totalRoadFeet 1200**. `PATCH
/api/plans/:id {status:"county_submitted"}` → 200; readback confirms the
status persisted.

### Leg 5 — Subdivide into lots: PASS
`POST /api/parcels/1080/lots` → 201, lots 1081–1084 with synthetic
pre-recording APNs. Rollup: childCount 4, totalChildAcres 18,
parentBasisCents 40,000,000.

### Leg 6 — Lot basis allocation: PASS
`POST /api/parcels/1080/basis-allocation {method:"acreage"}` → 201, 4
allocations of exactly **10,000,000¢ ($100,000) each, sum 40,000,000¢** —
parent basis conserved to the cent.

### Leg 7 — Lot pricing: preview → lock: PASS (contract changed by the cure — see SD-DEF-2 observation)
`PUT pricing-rules {basePriceSource:"fixed_per_acre", fixedPerAcreCents:
4,000,000}` → 201. Preview → base $40,000/acre, grid **4 × 18,000,000¢
($180,000)** — exact.
**Lock contract change observed:** a bare `POST …/pricing-rules/lock {}`
now returns **422 VALIDATION_FAILED** — `reviewDueAt` is a required field
(expected string, received undefined). With an operator-chosen
`reviewDueAt: "2027-03-01T00:00:00.000Z"` supplied → **200**, `lockedAt
2026-12-01T16:14:06.643Z`; readback: every child's `listPrice` pushed to
**"180000"** with its allocated basis ($100,000) alongside. (The 422 was
first observed on the org-18 attempt and re-confirmed as the contract on
org 157 by the successful dated lock; the bare-lock 422 itself was not
re-run on org 157 — labelled accordingly.)

### Leg 8 — Permit checklist: PASS — **SD-DEF-1 FRESH RETEST: PASS**
Templates list → 200 (4 Tennessee templates +
`generic_residential_subdivision_v1`; still no Texas template — same
observation as the prior walk). On the FRESH checklist created in THIS walk
(`95b8938c-…`, org 157, parcel 1080):
- `POST /api/parcels/1080/permits {templateKey:
  tn_williamson_residential_subdivision_v1}` → **201, 14 gates**.
- `GET /api/parcels/1080/permits` immediately after create → **200**, the
  fresh checklist found, 14 gates, `completedCount: 0`. (This is the exact
  create→read pair that returned 500 on every attempt in the original walk.)
- `PATCH /api/permit-gates/c822f25e-… {status:"approved"}` → **200,
  `approved`** (gate 1 through the real path).
- `GET /api/parcels/1080/permits` after approval → **200**, 14 gates,
  `completedCount: 1`, 1 gate `approved` in the payload; a second
  consecutive GET → 200 again (not transient).
- DB cross-check (org 157, app's own `pg`): `permit_gates` = **1 `approved`
  / 13 `not_started`** — payload and DB agree exactly.
**SD-DEF-1 retest verdict: the full fresh create → read → gate-approve →
read cycle works end-to-end at this build. SD-DEF-1 stays discharged — now
proven on a fresh checklist, not only on the cured build's old fixture.**

### Leg 9 — Feasibility run + decision desk: PASS
Engine registry lists `subdivision_feasibility` (produces gross_sellout,
project_cost_before_carry, margin_*, profit, irr, hold_months). Required
inputs (from the engine's own errors): `landCostCents, lotCount,
grossProceedsCents, absorptionLotsPerMonth, wastewater ∈ {sewer, septic}`.
Preview (land 40,000,000¢; 4 lots; gross proceeds 72,000,000¢; absorption
0.25/mo; septic) → 200: **gross_sellout 72,000,000¢ exact**; every
cost-dependent metric **null, not zero**, with labelled assumptions — the
same honest-null behaviour as the prior walk. Scenario persisted → 200,
id 16. **Decision desk:** `POST /api/subdivision/decide {kind:"pursue",
choice:"pursue", rationale, inputs, reviewDueAt:"2027-03-01T00:00:00.000Z"}`
→ **200, decisionId 23, scenarioId 17**. DB-verified snapshot 23: kind
`pursue`, pack `subdivider`, `review_due_at 2027-03-01`, **scenarios cite
the `subdivision_feasibility` run**; the desk auto-cited the newest screen
run (run 9) as derived assumptions. `GET /api/decisions/due` → `{due: [],
count: 0}` — correct: the review date is future, so the outcome leg remains
structurally owed to the dated-outcome loop, not failed here.

### Leg 10 — Lot disposition: sell lot 1, realize COGS: PASS
Buyer attached (`PATCH /api/lots/1081 {buyerId:163}` → 200), then
`POST /api/lots/1081/realize-cogs {salePriceCents: 18,500,000,
closingDate:"2026-12-01"}` → 200: **realizedCogsCents 10,000,000**,
realizedSalePriceCents 18,500,000. Rollup: lot 1 `sold`, soldPrice "185000",
buyerId 163; soldChildCount 1, **soldProceedsCents 18,500,000**,
remainingChildCount 3, remainingChildAcres 13.5,
blendedCostPerRemainingAcreCents 1,592,593 (= (40,000,000−18,500,000)/13.5,
exact), breakevenAtCurrentAskingCents **−32,500,000**, pipelineCounts
`{sold: 1, owned: 3}`. Every figure identical to the prior walk.

### Leg 11 — Money figures land where they should: PASS
- `GET /api/lots/economics-summary` → `{plansCount: 1, lotsAllocated: 4,
  lotsSold: 1, basisAllocatedCents: 40,000,000, realizedSaleProceedsCents:
  18,500,000, realizedCogsCents: 10,000,000}` — exact.
- `GET /api/subdivider/dashboard` → `{hasData: true, parentCount: 1,
  totalChildLots: 4, soldChildLots: 1, totalParentBasisCents: 40,000,000,
  totalSoldProceedsCents: 18,500,000, recoveredPct: 46, stalledGates: 0}` —
  18.5/40 = 46.25 → 46, exact. Re-read at walk close: identical.
- `GET /api/parcels/1080/pro-forma?holdingCostMonthlyCents=50000` → gross
  proceeds 72,000,000¢, COGS 40,000,000¢, net margin before carry
  **32,000,000¢**; carry **refused, not assumed** (`timelineFound: false`,
  same Bastrop/TX timeline-coverage observation as the prior walk).

### SD-DEF-2 observation (observation only — NOT a verdict on bar (b))
What this walk's lot-pricing lock actually produced at this build:
1. **First lock (Leg 7, review date supplied, NO feasibility scenario yet
   on file for the parcel):** 200, prices saved and pushed to list prices,
   but `decisionRecorded: false`, `decisionSnapshotId: null`, response
   `reviewDueAt: null`, with an explicit `decisionWhy`: *"No feasibility
   scenario is on file for this parcel, so prices were saved and no
   decision was recorded. A decision that cites nothing would have nothing
   to be graded against — run the feasibility analysis on the parent
   parcel, then lock again to record one."* DB confirms: no snapshot
   existed after this lock.
2. **Re-lock (after Leg 9 persisted the feasibility scenario):** `POST
   …/pricing-rules/lock {reviewDueAt:"2027-03-01T00:00:00.000Z"}` → 200,
   `decisionRecorded: true`, `decisionSnapshotId: 24`, `reviewDueAt:
   "2027-03-01T00:00:00.000Z"`. DB-verified snapshot 24: kind `price`, pack
   `subdivider`, choice *"Lock asking prices on 4 lot(s) — $720,000.00
   total"*, **`review_due_at 2027-03-01`**, and **`scenarios` cite the
   `subdivision_feasibility` run** (gross_sellout 72,000,000¢ predicted).
So on this walk the lock decision, when recorded, cites an engine scenario
and carries an operator-chosen review date — the shape seat 3's records
attribute to the #716 cure. Recorded as an observation of walk behaviour
only; grading bar (b) is not this lane's call.

### Pax leg: NOT EXERCISED (bar-(c) finding, not a walk failure)
Grep evidence at current main `956ee305` (authenticated GitHub contents API
for `server/ai/tools.ts`, blob `ad4e88a54d27ea40c4208f7c097a8838e0fca1c1`,
fetched this run; copy at
`~/workspace/scratch/subdiv-walk-20261201/tools-at-956ee305.ts`): 105 unique
tool names; `grep -in "subdiv|permit|plat|feasib"` returns only two
`permitted` scope-check lines (2031, 2036); no lot, subdivision-plan,
permit-gate, lot-pricing or feasibility tool exists. There is still no Pax
surface for this vertical to exercise — unchanged from the 2026-11-20 walk.

### Not walked / not claimed
- **Dated outcome leg:** structurally un-walkable same-day — both recorded
  decisions carry review date 2027-03-01; grading happens when they come
  due.
- **Seller-financed lot sale (LOT → NOTE bridge):** not walked (cash sale
  via realize-cogs, as in the prior walk); remains unproven by this walk.
- **Bundle evidence:** the build identity for this walk is the deploy gate
  above (check-runs first-hand + seat 2's served-bundle verification); no
  separate bundle leg was run by this lane.

### New defects
**None.** No SD-DEF-3 is filed: every leg passed, and the only surprise —
the lock's new required `reviewDueAt` — is the cured contract behaving as
designed (422 with a precise field-level message; dated lock succeeds),
not a defect.

### Stability protocol
Applied throughout (Tom's 2026-12-01 directive): this lane ran light
in-machine scripts only — no heavy leg was run, so the fleet heavy-leg lock
was never needed; the walk was seat 6's already-claimed item; staging work
was confined to the fresh dedicated org 157 (the org-18 error above is
reported in full); GitHub reads used the authenticated gh.py route only; no
Gmail use. No OOM kills, transport errors, or lock contention observed.

## Verdict (2026-12-01 re-walk)

**GREEN end-to-end — 11 of 11 legs PASS on fresh org 157 at main 956ee305
(deploy v212).** The subdivision core loop re-proves money-exact at the
current build: activation → parent parcel ($400k basis) → screen (2
triggers fire / 5 honestly not determinable; yield high 18 computed, low
refused) → drawn plan (GeoJSON summarised server-side) → 4 lots → basis
conserved to the cent → pricing grid locked onto list prices → feasibility
+ a gradeable pursue decision citing scenario and screen → lot 1 sold
($185k, COGS $100k) → Finance economics summary, subdivider dashboard (46%
recovered) and pro-forma landing the same figures. **SD-DEF-1 is re-proven
discharged on a FRESH checklist** (create → read → approve → read, all 200,
DB-agreeing). The lot-pricing lock's behaviour changed with the cure: it
now requires an operator review date, records no decision when no
feasibility scenario is on file (and says why), and records a
scenario-citing, review-dated decision on re-lock once one is (observation
only — bar (b) grading is not this lane's call). The Pax leg remains NOT
EXERCISED: no subdivision tool surface exists at this build (grep evidence
above). No new defects. No lift PR is filed by this lane; this is journey
proof — bar (a) — only.
