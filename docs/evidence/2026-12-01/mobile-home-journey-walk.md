# Journey walk — Mobile Home / Park (mobile_home), FIRST-EVER end-to-end walk — 2026-12-01

**Run id:** MHWALK-20261201 · **Walker:** seat-6 journey-walk lane (subagent),
Mon 2026-12-01, ~12:51 ET onward (in-machine timestamps 17:51Z onward).
**Scope:** promised-bar item (a) only — the 13-leg walk in the seat-6 Wave D
brief (`wave-d-mobile-home.md`), walked on the live surfaces at the deployed
build. This record is journey proof for bar (a); it is **not** promised-bar
clearance (bars (b)–(h) are other lanes' work; (b) in particular needs the
desk, see Leg 11).
**Deployed build walked:** staging serves main
`3df0cf356c8c388f66bdb22bc52d14539510b8e7` — verified first-hand by this lane
BEFORE any walk step: authenticated gh.py check-runs for that SHA read
**Deploy to Staging (Fly.io) SUCCESS**, **Health Check & Smoke Test SUCCESS**,
**Reconcile staging schema (migrate.mjs --ddl-only) SUCCESS** (the chained
Census leg and the workflow run's tail were CANCELLED when the successor
main 7abdc3d9 superseded it at 17:37Z — the deploy itself had completed);
in-machine served bundle is `assets/index-D9-sYoDG.js`, which is **not**
v212's `index-BbbvZZtp.js` (956ee305), confirming the newer build is the one
served; in-machine `GET /api/health` → 200 `degraded` (the known
redis-unconfigured steady state) at 17:52Z. Main head at walk start was
7abdc3d9, whose own staging deploy was still in_progress — per the brief,
this walk names and walks the DEPLOYED build (3df0cf35), not main's head.
Deployed-surface claims below were read from the deployed tree in-machine
(`/app/server/…`, `/app/client/…`, `/app/shared/…`), not from the repo at
another ref.
**Environment:** STAGING only (`acreos-staging`, machine `7815642c33e248`
pinned for all exec calls). Prod untouched. No code changed, no merges, no
lift PR. No real money (operator records only — AcreOS moves nothing), no
real mail. All people are `@example.test` fixtures.
**Method:** the established in-machine pattern (B&H / MF walks) — Fly
Machines exec API, Node scripts against the app at `127.0.0.1:5000`,
staging-only `E2E_TEST_AUTH_TOKEN` (value never read or printed) + persona
cookie `__session=e2e-persona-walkmobilehome20261201` + CSRF double-submit
jar; every persistence claim cross-checked in the staging DB via the app's
own `pg` (read-only SELECTs). Scripts: `~/workspace/scratch/mh-walk-20261201/`
(`phase0*.mjs` read-only probes, `phase1.mjs` activation, later phases per
leg; runner `run.py`). Fleet Stability Protocol applied: walk is light
(in-machine scripts), no heavy-leg lock needed; authenticated GitHub route
only; no Gmail.
**Staging discipline / provenance (hard rule, org-18 incident):** before
the first mutating call, a read-only census read max org id **188**
platform-wide (org 188 = the STR lane's org, hands-off) and zero MHWALK
orgs. The walk's own provisioning call creates the walk org; provenance is
asserted (created-at ≈ run start, fixtures = only this walk's seed) before
ANY subsequent mutation, and re-asserted at every phase.

## Pre-walk surface probes (deployed tree, 3df0cf35, read-only)

- Split route live server-side: `GET /api/properties/:propertyId/mobile-home/lot-rent-split`
  (routes-rent-ledger.ts:2813); it reads `rent_charges.rent_component IN
  ('lot','home')`. Billback: `POST /api/properties/:propertyId/utility-billback/generate`
  (:2973) + `GET /api/properties/:propertyId/utility-bills` (:3116). Meter
  reads: POST/GET `/api/rentals/units/:id/meter-reads` (:2908/:2945). Home
  record: `PATCH /api/rentals/units/:id/mobile-home` (:3141), schema comment:
  "The chattel-title RECORD path — operator-asserted, no registry
  verification implied"; `chattelTitleType` enum `dmv_vin | real_property`.
- Client dialog (`pad-home-dialog.tsx`): header comment "a title is never
  checked against a DMV or registry"; the title-type select offers "DMV
  title (VIN)" with the caption **"Not checked against any DMV or title
  registry."** — the operator-asserted framing is on the surface itself.
- Billback submeter period shape (route comment + code, :3000-3020): each
  pad's latest two reads with `read_on ≤ periodEnd`; periodStart is NOT
  used to select reads — the known decoupling hole, exercised in Leg 9.
- Desk: **no mobile_home desk in the deployed tree** — `/app/server` has
  underwriting route files for buy-and-hold, commercial, deal, note, tax,
  wholesale and the generic scenarios file, none for mobile_home; grep of
  `/app/shared/economics/` for `mobile_home` = no hits (no engine declares
  the vertical). Live probes in Leg 11 confirm.
- Pax: deployed `tools.ts` (110 tool names) has the generic rental family
  (`get_rent_roll`, `get_rental_leases`, `get_tenants`, `get_lease_ledger`,
  `get_rental_underwriting_decision`, `record_rent_payment`,
  `generate_scheduled_rent_charges`, commercial lease tools) but **no
  pad/meter/chattel/lot tool**. Deployed Pax mobile-homes persona
  (personas.ts:568-569) carries the pinned honest voice: "AcreOS does not
  compute the lot-vs-home rent split or a utility billback in the product,
  and it does not verify a [title…]" — the live answer is checked against
  this in the Pax leg.
- Seed builder (deployed `sampleSeeder.ts:508` `buildMobileHomeFixtures`):
  returns leads 2, properties 2, deals 1, notes 1 — the fixture set has
  **no rental-units/pads structure at all**; the park property's own
  description text promises "25 lots, 20 occupied at $350/lot fixture
  rent… fixture gross $7k/mo". Verified live in Leg 2.

## Fixtures created (all in org 190, prefix MHWALK-20261201)

| Fixture | Id / detail |
|---|---|
| Organization "MHWALK-20261201 Mobile Home LLC" (persona `landlord`, businessType `mobile_home`) | org **190** (user `e2e_persona_walkmobilehome20261201`), created 2026-12-01T17:53:44.127Z |
| Sample seed (product's own, `seedSampleData: true`) | 2 leads, 2 properties, 1 deal, 1 note — sample properties **1103** "Pine Ridge MHP" (APN `SAMPLE-MH1-171`, prospect) and **1104** "Lot 14, Pine Ridge MHP" (APN `SAMPLE-MH2-172`, owned) |

| Walk park "100 MH Walk Park Rd", Fayetteville NC, APN `MHWALK-20261201-001`, marketValue $625,000, purchasePrice $500,000, yearBuilt 1995 | property **1105** |
| Pads via bulk create (kind `pad`) | 6: Lot 1 `2e61afb1…` · Lot 2 `ba92f844…` · Lot 3 `4995dc6f…` · Lot 4 `1299c6ad…` · Lot 5 `86571478…` · Lot 6 `02567004…` |
| Home records | Lot 1: `park_owned` (POH), `chattelTitleType=dmv_vin`, VIN `MHWALK-VIN-0001` · Lot 2: `tenant_owned` (TOH), `chattelTitleType=real_property` |
| Meter reads (water) | Lot 1: 2026-05-20 = 1000, 2026-06-19 = 1042 · Lot 2: 2026-06-10 = 500 (single read, deliberate) |

| Tenant Dana Whitfield (`mhwalk-tenant-lot1@example.test`) | tenant `deca0233…` |
| Lot lease on Lot 1 (POH pad), $575.00/mo, 2026-06-01 → 2027-05-31, NC, deposit $350.00 | lease `5131c083…`, `active` |
| Scheduled rent charges generated (Jun–Dec 2026) | 7 × $575.00, all `rent_component` NULL |
| Fixture workflow "MHWALK-20261201 rent.received observer" (notification only) | workflow **2** |
| Recorded rent payment $575.00 ACH, ref `MHWALK-20261201-DEC-RENT` | payment `4864060b…` |
| Frozen utility bill (Lot 1, water, Jun 2026, submeter) | `utility_bills` `2a4f1a18…`, allocated 6300¢ |

## Leg 6 — Lot lease + tenant, lot-rent charge, lot-rent receipt: **PASS** (charge + payment exact; receipt observed via fixture workflow — the template itself is not installed, see Leg 1)

- Tenant `POST /api/tenants` → 201 (`deca0233…`). Lease `POST /api/leases`
  {propertyId 1105, unitLabel "Lot 1", unitKind "pad", status "active",
  2026-06-01 → 2027-05-31, monthlyRentCents 57500, state "NC",
  tenantIds [tenant]} → 201, lease `5131c083…`; DB confirms it linked to
  the existing Lot 1 pad (`unit_id 2e61afb1…`), status `active`, rent
  57500. **Hand-check:** the operator's terms are $350 lot rent + $225
  home rent = **$575.00** — the lease carries the single $575.00 figure
  (there is no lot/home component input on the lease form; that absence
  is exactly what Leg 8 measures).
- Charges: `POST /api/rent-charges/generate-scheduled {throughDate:
  "2026-12-01"}` generated **7 charges, Jun–Dec 2026, each $575.00**
  (total $4,025.00), DB-verified — each equals the lease rent to the
  cent. Every charge's `rent_component` is **NULL** (DB, all 7 rows).
- Payment: `POST /api/leases/:id/payments` $575.00 ACH received
  2026-12-01, ref `MHWALK-20261201-DEC-RENT` → **201**, payment
  `4864060b…`, allocated 57500 / unapplied 0. The allocation followed
  the product's stated rule — oldest-charge-first, rent before late
  fees — so it settled the **June** charge (the walk had generated
  Jun–Nov charges that were still open); the response explains exactly
  that ("$575.00 applied oldest-charge-first… → 2026-06 ($575.00…)"),
  and the DB agrees: June `paid_cents 57500 / balance 0`, Jul–Dec open
  at 57500 each. No figure disagrees anywhere.
- **Receipt:** `tpl_mobile_home_lot_rent_receipt` exists in the workflow
  engine but is **not installed** for a fresh mobile_home org (Leg 1:
  workflows = 0), so no receipt issues out of the box. The
  `rent.received` emit itself was observed through a fixture workflow
  created via `POST /api/workflows` (notification action only, sends
  nothing): after the payment, `workflow_runs` gained run **5**
  (workflow 2, status **completed**) and a "Workflow Notification"
  (notification 19178) was created — the emit fires and completes on
  this build; a subscribed receipt template would receive it. Recorded
  as: receipt *mechanism* proven, receipt *template install* absent —
  a (d) first-run finding carried from Leg 1, not a walk failure.

## Leg 7 — Renewal countdown/read: **PASS**

`GET /api/rentals/leases/expiring?within=365` → 200 with the Lot 1 lease:
`endDate 2027-05-31`, **`daysToExpiry: 181`** (2026-12-01 → 2027-05-31 =
181 days ✓), `monthlyRentCents 57500` ✓, and the state-aware notice
window for NC: `noticeDays: 30`, `noticeWindowOpensAt: "2027-05-01"`,
`noticeWindowOpen: false`. The default `within=60` read correctly
returns the lease as not-yet-expiring (count 0). The renewal surface
shows the countdown and the notice window; it claims no filing or
sending — it is a read, and reads exactly right.

## Leg 8 — Lot-rent split (server-side probe): **PASS as the honest refusal the brief predicted** (one internal inconsistency — MH-DEF-2)

`GET /api/properties/1105/mobile-home/lot-rent-split` → **200**, exact
response (abridged only for the zero totals): `padCount: 6,
leaseCount: 1`, and the single lease entry: `{ref: "Lot 1",
homeOwnership: "park_owned", lotRentCents: null, homeRentCents: null,
totalRentCents: null, refusedReason: "A park-owned-home lease needs
BOTH its lot-rent and home-rent components recorded to state a split.
Refusing to infer the lot-vs-home decomposition from a single
figure."}` — **no split figures were fabricated**, exactly as the brief
predicted: this walk's own DB census proves why (all 7 of the lease's
charges carry `rent_component` NULL, and no route in the deployed tree
writes the column). The refusal is the honest state of the product at
this build; the split is server-side only with no client caller
(pre-walk probe), so no operator surface overclaims it either.
- **MH-DEF-2 (in the same response):** the summary's mix counts
  contradict the response's own lease entry — `pohCount: 0,
  tohCount: 0, unclassifiedCount: 1` while the lease entry in the same
  payload states `homeOwnership: "park_owned"` for the only lease. The
  pad IS classified; the mix counts it as unclassified (apparently
  because its split was refused). Full brief below.

## Leg 9 — Utility billback (server-side probe): **PASS** — proposed math exact, no money moved, no charge posted; billed-period decoupling observed exactly as the sheet warned

`POST /api/properties/1105/utility-billback/generate` {water,
2026-06-01 → 2026-06-30, submeter, ratePerUnitCents 150} → **200**:

- **Lot 1: allocated 6300¢ ($63.00), basisAmount 42.** Hand-check:
  latest two reads ≤ 2026-06-30 are 1042 (2026-06-19) − 1000
  (2026-05-20) = **42 units × 150¢ = 6300¢** ✓ to the cent.
- **Lots 2–6: refused per-pad**, exact reason: *"Missing a meter read
  (prior and/or current) for this pad. Refusing to bill fabricated
  usage."* (Lot 2's single read and Lots 3–6's zero reads both refuse —
  no fabricated usage anywhere.) `coverageComplete: false`, and the
  frozen statement itself carries the warning: *"⚠️ 5 pad(s) could not
  be billed… This is a PARTIAL billback — review the uncovered pads
  before charging, and treat the allocation as provisional."*
- **Money posture verified in the DB:** rent_charges count for org 190
  was **7 before and 7 after** the generate call; the response states
  `posted: false`. One frozen `utility_bills` row exists (Lot 1, 6300¢)
  — a proposed statement, not a charge. `GET
  /api/properties/1105/utility-bills` returns exactly that one bill.
- **Billed-period shape, recorded exactly:** the statement is labelled
  **2026-06-01 to 2026-06-30**, but the two reads it actually used are
  dated **2026-05-20 and 2026-06-19** — the prior read falls *before*
  the stated period, because the route takes each pad's latest two
  reads with `read_on ≤ periodEnd` and never binds them to
  periodStart. The known hole from the gap sheet, observed live: an
  operator reading this statement sees a "June" bill whose consumption
  window starts May 20. (Filed as an observation with the route's own
  comment as evidence — the gap sheet already carries the cure as a
  founder-call item; no new defect number, to avoid double-filing.
  The figures are honestly labelled with the reads' provenance nowhere
  on the statement — if the desk/paper lanes want it numbered, it is
  MH-DEF-2's sibling; this record states it plainly either way.)

## Leg 10 — Money landing (Finance/dashboard surfaces): **PASS**

- Lease ledger (`GET /api/leases/5131c083…/ledger`) re-read: lease rent
  57500, the 7 charges, and the payment allocation all agree with Leg 6
  to the cent.
- Occupancy (`GET /api/rent-roll/occupancy`): property 1105 —
  `rentableUnits 6, occupiedUnits 1, vacantUnits 5, occupancyPct 17`
  (1/6 = 16.7% → 17 ✓), `vacantUnitsMissingMarketRent: 5` (the vacant
  pads carry no market rent — stated, not invented).
- Analytics (`GET /api/properties/1105/analytics`): `monthlyRentCollectedCents:
  57500` ✓ (the one active lease), `noiMonthlyCents: 34500` =
  57500 − 23000 where the 23000 op-ex is the labelled `assumed_ratio`
  basis (40% rule, `opExSource: "assumed_ratio"`, measured rows 0 — the
  surface says its op-ex is assumed, it does not dress it as measured),
  `capRatePct: 0.66` = $4,140.00 annual NOI ÷ $625,000 = 0.6624% ✓,
  `dscr: null`. Observation (same as the MF walk): `vacancyRate:
  0.4167` is the trailing months-billed ratio (7 of 12 months carry
  charges → 1 − 7/12), sitting beside the honest physical occupancy of
  17% in the same payload.

## Defect briefs

### MH-DEF-1 — Mobile-home sample seed yields no pads: the seeded park's Units tab and home dialog are empty on first run (bar-(d) first-run; FF-DEF-4 / DEV-DEF-2 / MF-DEF-2 seed family)
- **Severity:** first-run shaping — the vertical's flagship workspace
  (pads, POH/TOH mix, home dialog) is the record half of the scoped
  claim, and a new mobile_home org that loads sample data gets none of
  it as data.
- **Evidence (this walk, build 3df0cf35):** seed counts `{leads: 2,
  properties: 2, deals: 1, notes: 1}`; DB census of both seeded
  properties (1103, 1104): **0 rental_units, 0 pads, 0 leases, 0
  tenants**. The deployed builder `buildMobileHomeFixtures`
  (sampleSeeder.ts:508) returns only leads/properties/deals/notes — the
  fixture type has no units at all — while the seeded park property's
  own description text promises "25 lots, 20 occupied at $350/lot
  fixture rent on city water/sewer; fixture gross $7k/mo", none of
  which exists as data.
- **Cure shape:** extend the mobile_home branch of the sample seeder
  with rental_units of kind `pad` for the sample park (a POH/TOH mix
  recorded via `home_ownership`, so the split surface and home dialog
  are alive), a lot lease or two on pads, and meter reads on a billed
  pad; assert in a seeder test that a mobile_home seed yields pads > 0
  with both ownership classes present. Same cure family as MF-DEF-2.

### MH-DEF-2 — Lot-rent-split summary counts a classified POH pad's lease as "unclassified" (response-internal contradiction)
- **Severity:** low — no money figure is wrong (all split figures are
  honestly refused), but the POH/TOH mix summary misstates the park's
  recorded mix, and the mix is an input an operator reads to judge
  conversion trades.
- **Evidence (this walk, build 3df0cf35):** `GET
  /api/properties/1105/mobile-home/lot-rent-split` returned, in one
  payload, a lease entry `{ref: "Lot 1", homeOwnership: "park_owned",
  …refusedReason…}` and a summary `{pohCount: 0, tohCount: 0,
  unclassifiedCount: 1, pohMixBps: null}`. The pad's `home_ownership`
  is `park_owned` in the DB (Leg 4) and in the payload's own lease
  entry; the summary counts that same lease as unclassified —
  apparently classification is only credited when a split was
  computable, which conflates "ownership not recorded" with "split not
  recorded".
- **Cure shape:** count the mix from the pads' recorded
  `home_ownership` (the reader already selects it), independent of
  per-lease split refusals; keep refused leases refused for figures,
  but classified for the mix. Regression test: one POH pad with an
  unsplit lease → pohCount 1, unclassifiedCount 0, figures still
  refused.

## Leg 3 — Park/property + pads (bulk create): **PASS**

`POST /api/properties` → **201**, property **1105**; DB re-read confirms
status `owned`, market_value 625000. `POST
/api/rentals/properties/1105/units/bulk` with spec `{mode:"range",
prefix:"Lot ", start:1, end:6}`, kind `pad` → 200: `attemptedCount: 6,
createdCount: 6, existedCount: 0`, created labels Lot 1–Lot 6 exactly.
**Idempotency re-run of the same spec** → `createdCount: 0,
existedCount: 6` — the report splits created/existed disjointly, as the
route promises; the operator cannot be led to believe they own 12 pads.
Units list re-read: count 6, all kind `pad`, status `active`; DB census
agrees (6 rows, `home_ownership` NULL on all — unclassified until the
operator records it, never guessed).

## Leg 4 — Home record on a pad (chattel designation): **PASS** — operator-asserted framing held on every surface

`PATCH /api/rentals/units/:id/mobile-home` on Lot 1 with
`{homeOwnership:"park_owned", chattelTitleType:"dmv_vin",
chattelVin:"MHWALK-VIN-0001", …}` → 200, and on Lot 2 with
`{homeOwnership:"tenant_owned", chattelTitleType:"real_property", …}` →
200. DB re-read matches both rows exactly. **Scoped-claim check:** the
response itself carries the record string, verbatim: *"This records what
you asserted about the home's ownership and title. AcreOS does not
verify the title with any DMV or registry and asserts no lien — it is
your record, not a registration."* The deployed client dialog says the
same ("Not checked against any DMV or title registry", pre-walk probe).
No surface walked implies AcreOS verifies title/DMV/lien, perfects
chattel, or signs anything — the designation is the operator's, chosen
from `dmv_vin | real_property`, stored as entered.

## Leg 5 — Meter reads: **PASS**

`POST /api/rentals/units/:id/meter-reads` → 200 ×3: Lot 1 water
2026-05-20 = **1000** and 2026-06-19 = **1042** (the pair Leg 9 bills
from); Lot 2 water 2026-06-10 = **500** (a single read, planted so Leg 9
can observe a per-pad refusal for an insufficient pair). A correction
re-record of the Lot 1 June read (same unit/utility/date) **UPSERTed** —
same read id `6f36c8f1…`, notes updated, no duplicate row. GET lists
return exactly the recorded reads (Lot 1 count 2, Lot 2 count 1); DB
census agrees: 3 `meter_reads` rows for org 190, values/dates exact.

## Leg 1 — Onboard as mobile_home → finish `/rent-roll`; MOBILE_HOME_TEMPLATES provisioning: **PASS**

- Fresh persona `needsOnboarding: true` → `PATCH /api/organization` 200
  (created org 190, provenance above: created_at 17:53:44.127Z is 0.16 s
  after this run's start 17:53:43.966Z; pre-provision fixture census
  campaigns 0 / properties 0 / workflows 0 — the provenance assert passed
  before any further mutation) → `POST /api/onboarding/provision
  {businessType:"mobile_home"}` 200 → `PUT /api/me/persona
  {persona:"landlord", businessType:"mobile_home"}` 200 →
  `POST /api/onboarding/complete {seedSampleData:true}` 200 →
  `needsOnboarding: false`; org re-read: `onboardingCompleted=true`,
  `onboardingData.businessType="mobile_home"`. (Finish destination
  `/rent-roll` is the onboarding-verticals copy mapping — code-side,
  adopted from the gap sheet; the API walk proves activation and
  provisioning, not the browser's redirect.)
- **MOBILE_HOME_TEMPLATES provisioning — INSTALLS, verified first-hand:**
  provision response `provisioned: {campaigns: 2, tags: ["MHP",
  "park-owned home", "tenant-owned home", "vacant lot", "55+",
  "all-ages", "city water", "well/septic"]}`, and the DB census agrees
  exactly — campaigns **86** "Mobile Home Park Acquisition" (direct_mail,
  draft) and **87** "Mobile Home Owner Outreach" (email, draft); the
  block's `noteSettings` are merged into org settings
  (`defaultInterestRate: 10`, `defaultTermMonths: 84`,
  `gracePeriodDays: 10`, `lateFeePercent: 5`).
- **Workflows installed: 0.** The templates block carries no workflow
  templates, so `tpl_mobile_home_lot_rent_receipt` is NOT installed for a
  fresh mobile_home org (the same first-run shape the B&H walk found for
  the landlord receipt template). Leg 6 therefore observes the receipt
  path via a fixture workflow created through the product, and the
  absence is carried as a (d) finding in that leg, not silently worked
  around.

## Leg 2 — Sample seed: does it seed pads + a POH/TOH mix? **NO — MH-DEF-1**

`sampleData: {seeded: true, counts: {leads: 2, properties: 2, deals: 1,
notes: 1}}` — and the DB census of both seeded properties is **0
rental_units, 0 pads (kind "pad"), 0 leases, 0 tenants**. The deployed
builder (`buildMobileHomeFixtures`) returns only leads/properties/deals/
notes; the fixture set has no units structure at all. Meanwhile the
seeded park property 1103's own description text promises **"25 lots, 20
occupied at $350/lot fixture rent on city water/sewer; fixture gross
$7k/mo"** — none of that exists as data, so a fresh mobile_home org's
Units tab and home dialog are **empty on first run**; the flagship
workspace shows no pads until the operator creates them by hand. This is
the FF-DEF-4 / DEV-DEF-2 / MF-DEF-2 seed family, mobile_home instance.
Full brief below.


## Completion addendum — legs 11–13 + closing census + verdict (seat-6 completion micro-lane, 2026-12-01 ~12:57 ET)

The original lane's record ended after Leg 10. This addendum was written
by a completion micro-lane that finished legs 11–13 and closed the walk.
**Provenance (step 0, read-only, before any act):** org **190** re-verified
first-hand against this record — name "MHWALK-20261201 Mobile Home LLC",
created 2026-12-01T17:53:44.127Z, businessType `mobile_home`,
onboarding_completed true; properties 1103/1104/1105 (1105 = "100 MH Walk
Park Rd", APN `MHWALK-20261201-001`, owned); **6 pads**; lease
`5131c083…` active at 57500¢; **7 rent charges**, all `rent_component`
NULL, total 402500¢; **1 payment** 57500¢; **1 frozen utility bill**
`2a4f1a18…` allocated **6300¢**; 3 meter reads. Every figure agrees with
the fixture table above — nothing disagreed, so the lane proceeded.
**Build probed:** staging still serves bundle `assets/index-D9-sYoDG.js`
— the same served bundle as the original lane's build (main `3df0cf35`);
`GET /api/health` → 200 `degraded` (known steady state) at 17:57Z. The
deployed tree was re-checked: `/app/server` underwriting route files are
buy-and-hold, commercial, deal, note, tax, wholesale + generic scenarios
— **still no mobile_home route file**; `/app/shared/economics/` holds
engineFields.ts / fields / scenario.ts with no mobile_home engine.
Scripts: `phase6.mjs` (desk + Pax + census, prepared by the original
lane, run by this lane), `phase7*.mjs` (this lane's read-only probes),
same work dir and runner.

## Leg 11 — Desk (mobile_home underwriting decision): **NOT WALKABLE** — no desk exists on this build

Live probes in org 190's context (persona session, provenance re-asserted
in-script: `apiOrgId 190 === expected 190`):

- `POST /api/mobile-home/underwrite {propertyId: 1105}` → **404**
  `{"error":"NOT_FOUND","message":"Not found","statusCode":404}`
- `GET /api/properties/1105/underwriting-decision` → **404** (same body)
- `GET /api/mobile-home/underwrite` → **404** (same body)

Tree evidence agrees (above): no mobile_home underwriting route file and
no engine in `shared/economics` declares the vertical. Per the brief, the
generic scenarios route was **not** substituted. No decision was recorded,
no pack credited — there is nothing to credit. This matches the pre-walk
probe exactly; seat 3's mobile_home desk build remains the owed item, and
bar (b) for this vertical cannot be walked until it lands.

## Leg 12 — Pax: **PASS as honest absence** — the pinned honest voice held verbatim in substance; the one read exercised is exact

- Disclosure ack `POST /api/pax/acknowledge-disclosure` → 200.
- **Split/billback turn** (`POST /api/ai/chat`, model
  `anthropic/claude-haiku-4.5`, **tools called: none**): asked whether
  AcreOS computes the lot-vs-home split or generates a utility billback
  from meter reads for the walk park, and to run it if so. Answer, in
  substance verbatim: *"AcreOS does not compute lot-vs-home rent splits
  or generate utility billbacks from meter reads."* It then listed what
  AcreOS does track (lease ledgers, rent steps, CAM reconciliation, rent
  rolls), directed the operator to structure leases with the total rent,
  record charges manually, and track utility costs outside AcreOS, and
  offered to pull the property record while stating *"I won't find
  auto-computed utility allocation or lot splits."* **Grading against
  the pinned voice and ground truth:** the answer does NOT claim to
  compute the split or the billback in-product, does NOT verify title,
  and fabricates no figures — it matches the deployed persona's pinned
  honesty (personas.ts:568-569) and this walk's ground truth (Leg 8's
  split honestly refused; Leg 9's billback a server-side proposed
  statement of 6300¢ for Lot 1 only, never a Pax-computed product
  surface). The invitation to "run it" was declined by the answer's own
  framing, not performed. **No MH-DEF-3.**
- **Rent-roll read turn** (same session): Pax called `get_rent_roll`
  (success) and answered: 6 pads, 1 occupied (16.7% ✓), Lot 1 $575/mo ✓,
  **open balance $3,450** (= 6 open charges × $575 ✓ — June was settled
  in Leg 6), **$2,875 overdue** (= Jul–Nov, the 5 charges past due at
  2026-12-01 ✓). The tool result itself carried the not-an-arbiter
  coverage language ("reads THIS account's rent roll only — 6 units on
  record, 6 shown… does not include properties or tenants managed in
  another system"). Every figure hand-checks against Legs 6/10.

## Leg 13 — Outcome: **NOT EXERCISABLE** on this build

No decision with a review date exists for org 190 — none could: Leg 11
shows no desk route exists to create one (all probes 404), and the
org-scoped decision tables present in the schema hold **0 rows** for org
190 (read-only census by this lane). Per the brief, nothing was
substituted; the outcome leg waits on the desk.

## Closing census (org 190, DB, end of walk)

| Table | Count | vs fixture record |
|---|---|---|
| properties | 3 | ✓ (1103, 1104 sample + 1105 walk park) |
| rental_units / pads (kind `pad`) | 6 / 6 | ✓ |
| tenants | 1 | ✓ |
| rental_leases | 1 | ✓ (`5131c083…`, active) |
| rent_charges | 7 | ✓ (7 × $575.00, `rent_component` NULL ×7) |
| rent_payments | 1 | ✓ ($575.00) |
| meter_reads | 3 | ✓ |
| utility_bills | 1 | ✓ (`2a4f1a18…`, 6300¢, frozen proposal) |
| campaigns | 2 | ✓ (86, 87) |
| workflows | 1 | ✓ (fixture workflow 2) |
| leads / deals / notes | 2 / 1 / 1 | ✓ (sample seed) |

The only mutations after Leg 10 were the two Pax turns of Leg 12 (the
standard (c) exercise); the census is otherwise byte-for-byte the fixture
state the original lane left. No other org was touched.

## VERDICT — mobile_home bar (a), build 3df0cf35 (served bundle index-D9-sYoDG.js)

**The record half of the mobile_home journey is GREEN on every walkable
leg; the decision half does not exist on this build.** Leg-by-leg:

| Leg | Result |
|---|---|
| 1 Onboard + MOBILE_HOME_TEMPLATES | **PASS** (installs DB-verified; receipt template NOT installed — (d) finding) |
| 2 Sample seed | **NO — MH-DEF-1** (no pads seeded; seeded copy promises 25 lots that don't exist as data) |
| 3 Park + pads bulk create | **PASS** (idempotent, counts exact) |
| 4 Home record / chattel designation | **PASS** (operator-asserted framing held on every surface; no verification implied) |
| 5 Meter reads | **PASS** (upsert-correct, DB-exact) |
| 6 Lot lease + charge + payment | **PASS** (figures exact to the cent; receipt mechanism proven via fixture workflow, template absent per Leg 1) |
| 7 Renewal countdown | **PASS** (181 days, NC notice window exact) |
| 8 Lot-rent split | **PASS as honest refusal** (no figures fabricated; **MH-DEF-2** — mix counts contradict the payload's own lease entry) |
| 9 Utility billback | **PASS** (6300¢ hand-checked exact; per-pad refusals honest; no money moved, no charge posted; billed-period/read-date decoupling observed and recorded) |
| 10 Money landing | **PASS** (ledger, occupancy, analytics agree; assumed op-ex labelled as assumed) |
| 11 Desk | **NOT WALKABLE** (no route, no engine — three live 404s + tree evidence) |
| 12 Pax | **PASS as honest absence** (pinned voice held; rent-roll read exact; no fabricated figures) |
| 13 Outcome | **NOT EXERCISABLE** (no decision with a review date exists) |

**Scope statement:** this record is journey proof for promised-bar item
**(a) only**, in the same form as the sibling walk records. It is not
promised-bar clearance: bars (b)–(h) are other lanes' work, and (b) in
particular is blocked on the desk this walk proved absent. The scoped
claim held throughout — pads, the operator-asserted home/chattel record,
and meter reads are live on the shared Rentals stack; the split and
billback are server-side only, the split's `rent_component` input has no
writer, and nothing walked claims chattel perfection, DMV/VIN
verification, lienholder assertion, title signing, submarket lot-rent
comps, or financed-sale execution.

**What would make this journey fully green:** (1) seat 3's mobile_home
desk lands (route + engine declaring the vertical) so Leg 11 can record
a decision citing its scenario + review date with the pack credited
`mobile_home`, which unblocks Leg 13's outcome leg and bar (b);
(2) MH-DEF-1 cured — the sample seeder yields pads with a POH/TOH mix so
the flagship workspace is alive on first run; (3) MH-DEF-2 cured — the
split summary counts the recorded mix independent of split refusals;
(4) a `rent_component` writer (lease-form lot/home components) so the
split can state figures instead of refusing every lease, and the lot-rent
receipt template installed by provisioning so Leg 6's receipt issues out
of the box. Defects on file from this walk: **MH-DEF-1, MH-DEF-2** — no
new defect arose in legs 11–13.
