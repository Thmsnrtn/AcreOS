# Journey walk — Short-Term Rental, FIRST-EVER end-to-end walk (gap-sheet item 4 / bar (a)) — 2026-12-01

**Run id:** STRWALK-20261201 · **Walker:** seat-6 journey-walk lane (subagent),
Tue 2026-12-01, ~12:15 ET onward (in-machine timestamps 17:15Z onward; walk
legs 17:34–17:36Z, Pax leg ~17:40Z).
**Scope:** promised-bar item (a) only — the 10-step walk in the Wave C STR
brief against the scoped claim (g): *"record and analyse stays you enter or
import from your own channel exports: bookings ledger, occupancy/ADR/RevPAR,
per-stay P&L, turnover tasks."* Never claimed and never implied as found:
Airbnb/Vrbo integration, channel-manager sync, dynamic/market pricing, tax
filing, permit compliance. This record is journey proof for bar (a); it is
**not** promised-bar clearance (bars (b)–(h) are other lanes' work).
**Deployed build walked — TWO builds, named exactly, because the fleet
deployed mid-walk:** Legs 1–8 and the closing census were walked on staging
serving main **`956ee3055345ce3fb8ce1fcbd943b3be9ec1337a` (Fly release
v212)** — the build actually deployed at walk start, verified first-hand
BEFORE any mutation by three ground truths: (1) authenticated gh.py
check-runs — the last SUCCESSFUL "Deploy to Staging" run was 956ee305's
(15:00–15:25Z) and the 3df0cf35 deploy was still in progress (pre-deploy
tests) at walk start; (2) in-machine — served HTML referenced bundle
`index-BbbvZZtp.js` (the v212 bundle) and the deployed tree mtimes were
15:19–15:21Z; (3) in-machine `GET /api/health` → 200 `degraded` (the known
redis-unconfigured steady state). The phase-3 close re-read at 17:35:48Z
still showed bundle `index-BbbvZZtp.js`. At **17:35:49Z the 3df0cf35 deploy
landed** (Fly machines entered `replacing` on a new deployment image) — one
second after the last v212 read. The Pax leg (Leg 9) and a continuity
re-check therefore ran on the newly deployed main
**`3df0cf356c8c388f66bdb22bc52d14539510b8e7`** (Deploy SUCCESS 17:36:24Z,
Reconcile migrate.mjs SUCCESS 17:37:07Z, Health & Smoke SUCCESS 17:36:45Z —
authenticated gh.py check-runs; in-machine health 200 `degraded`; new served
bundle `index-D9-sYoDG.js`). Every leg below names its build. (Main has
since moved again to 7abdc3d9 — not walked, not claimed.)
**Environment:** STAGING only (`acreos-staging`, web machine
`7815642c33e248` pinned for all exec calls). Prod untouched. No code
changed, no merges, no lift PR. No real money (stays are operator
*records* of payouts received on the channels' own rails — AcreOS charged
and holds nothing), no real mail, no Stripe anything. All guests are
`STRWALK-…` fixtures.
**Method:** the established in-machine pattern (B&H / FF / MF walks) — Fly
Machines exec API, Node scripts against the app at `127.0.0.1:5000`,
staging-only `E2E_TEST_AUTH_TOKEN` (value never read or printed) + persona
cookie `__session=e2e-persona-walkstr20261201` + CSRF double-submit jar;
every persistence claim cross-checked in the staging DB via the app's own
`pg` (read-only SELECTs). Scripts: `~/workspace/scratch/str-walk-20261201/`
(`probe*.mjs` deployed-tree reads, `phase1/1b.mjs` activation,
`phase2.mjs` property/stays/import/metrics/P&L, `phase3.mjs` turnover/desk,
`phase3c.mjs` new-build continuity, `phase4.mjs` Pax, `gate*.py`
authenticated check-runs, `machines.py` Fly state).
**Staging discipline / provenance (the org-18 hard rule, applied):**
before the first mutating call, a read-only census read max org id 160
platform-wide (161 by run start — another lane's org). The walk's own
provisioning call then created **org 188**, and provenance was asserted
before every subsequent mutation: org 188's `created_at` is
`2026-12-01T17:34:28.909Z`, 0.135 s after this run's start
(17:34:28.774Z), and its pre-provision fixture census was campaigns 0 /
properties 0 / workflows 0 / reservations 0. Every later phase re-asserted
`GET /api/organization` id == 188 before writing. No other org's data was
read for content, mutated, or deleted.

## Fixtures created (all in org 188, prefix STRWALK-20261201)

| Fixture | Id / detail |
|---|---|
| Organization "STRWALK-20261201 STR LLC" (persona `landlord`, businessType `short_term_rental`) | org **188** (user `e2e_persona_walkstr20261201`), created 2026-12-01T17:34:28.909Z |
| Sample seed (product's own, `seedSampleData: true`) | 2 leads, 2 properties, 2 deals, 0 notes — sample properties **1098** "42 Lakefront Dr" (`SAMPLE-ST1-711`, prospect) and **1099** "8 Summit View Way" (`SAMPLE-ST2-722`, owned); **0 units, 0 reservations** on either |
| Walk property "777 STR Walk Cabin Rd", Gatlinburg TN, APN `STRWALK-20261201-001`, marketValue $425,000, purchasePrice $380,000 | property **1100**, status `owned` |
| Unit "Cabin A" (kind `unit`, 3 bd / 2 ba, active) | `80654ac5-8bd4-4509-bfce-af77302ca09d` |
| Operating expense (for P&L allocation) | utilities $310.00 on 2026-10-10 (`isOperating: true`, server-derived) |
| Hand-recorded stays (all on Cabin A) | S1 `d3f7d4ed…` airbnb Oct 2–5 (3n) gross $600.00 · S2 `751d616f…` vrbo Oct 9–12 (3n) $660.00 · S3 `1e12cda8…` direct Oct 16–18 (2n) $380.00 · S4 `ec32ea9a…` airbnb Oct 23–25 (2n) $999.00 **cancelled** · S5 `b0dd61da…` direct Oct 28–29 (1n) $210.00, channel fee + taxes deliberately unrecorded |
| Imported stays (channel-export import route, channel `airbnb`) | Import One `257cd872…` Oct 5–7 (2n) $410.00, unitLabel "Cabin A" → resolved to the unit · Import Two `97e4907d…` Oct 19–21 (2n) $395.00, unitLabel "No Such Unit" → `unit_id` null (no unit invented) |
| Turnover tickets (Leg 7) | 6 `maintenance_tickets`, category `cleaning`, one per non-cancelled stay |

## Leg 1 — Onboard as short_term_rental → finish destination; provisioning install: **PASS** (stale copy + finish path filed as STR-DEF-1)

Build 956ee305. Fresh persona `needsOnboarding: true` → `PATCH
/api/organization` 200 (created org 188, provenance above) → `POST
/api/onboarding/provision {businessType:"short_term_rental"}` 200 → `PUT
/api/me/persona {persona:"landlord", businessType:"short_term_rental"}`
200 → `POST /api/onboarding/complete {seedSampleData:true}` 200 →
`needsOnboarding: false`; org re-read: `onboardingCompleted=true`,
`onboardingData.businessType="short_term_rental"`.

- **SHORT_TERM_RENTAL_TEMPLATES — INSTALLS, verified first-hand** (the gap
  sheet's description confirmed): provision response reads `provisioned:
  {campaigns: 2, tags: ["STR","Airbnb","VRBO","vacation rental","beach",
  "mountain","lake","high occupancy"]}`, and the DB census agrees exactly —
  campaigns **82** "Off-Market STR Acquisition" (direct_mail, draft) and
  **83** "Tired Host Outreach" (email, draft); the block's `noteSettings`
  are merged into org settings (`defaultInterestRate: 7.5`,
  `defaultTermMonths: 360`, `gracePeriodDays: 15`, `lateFeePercent: 5`).
  These are **off-market acquisition campaigns, not operator-side
  templates** — nothing installed touches stays, bookings or turnovers.
  Workflows installed: **0** (consequence observed in Leg 7).
  Scoped-claim check on this surface: the campaign copy mentions a
  *seller's* property being "currently on Airbnb, VRBO" — acquisition
  outreach wording, not an AcreOS sync/integration claim. Not a defect.
- **Finish destination actually served** (deployed source,
  `client/src/data/onboarding-verticals-data.ts:123–135` at 956ee305; the
  API walk proves activation/provisioning, not the browser redirect — same
  posture as the MF record): finish path is **`/rent-roll`**, CTA "Open
  your rentals →" — **not** the Bookings tab (`/leases?tab=bookings`).
  Stale copy, quoted verbatim (STR-DEF-1):
  - dataSub: *"Load sample data to see the workspace live, then bring in
    your properties. Honest note: AcreOS models term leases today —
    nightly-booking sync (Airbnb/VRBO) isn't built yet."*
  - finish blurb: *"The Rentals stack covers your properties, mid-term
    stays on the ledger, and maintenance dispatch — channel-manager sync
    is on the roadmap."*
  The sync honesty is correct (no sync exists and none is claimed — the
  scoped-claim guard holds), but "models term leases today" is false on
  this build: the Bookings ledger records nightly stays, computes
  occupancy/ADR/RevPAR and per-stay P&L (Legs 4–6 below, all live).

## Leg 2 — Sample seed: does it emit reservations/stays? **NO — verified** (STR-DEF-2)

Build 956ee305. Seed counts: `{leads: 2, properties: 2, deals: 2, notes:
0}`. Both sample properties have **0 rental_units and 0 reservations**
(DB census), and `GET /api/properties/:id/str-metrics` for November on
each returns the honest refusal — `bookedNights: 0, roomRevenueCents: 0,
occupancyBps: null, adrCents: null, revparCents: null,
availableUnitNights: null`. Root cause, read in the deployed tree: the
seeder's `SampleFixtureSet` type (`server/services/onboarding/
sampleSeeder.ts:147–152`) has **no reservations or units member at all** —
no business type's seed can emit a stay. The failure is compounded by the
fixtures' own prose: property 1098's description claims *"fixture history
shows ~82% occupancy at a $189 average nightly rate"* and 1099's claims
*"fixture calendar shows 21 booked nights next month, cleaner turnover
scheduled"* — none of that exists as data, so a fresh STR org's first-run
Bookings/metrics surfaces read completely empty. (The metrics engine
itself behaves honestly — nulls, not fabricated zeros.)

## Leg 3 — Create property + unit for STR operation: **PASS**

Build 956ee305. `POST /api/properties` → **201**, property **1100**; DB
re-read confirms status `owned`, market_value 425000. `POST
/api/rentals/properties/1100/units {label:"Cabin A", kind:"unit",
bedrooms:3, bathrooms:"2", status:"active"}` → 200, unit
`80654ac5…`. One operating expense entered for the Leg 6 allocation:
`POST /api/properties/1100/expenses` utilities $310.00 on 2026-10-10 →
200, `isOperating: true` (server-derived).

## Leg 4 — Record stays + channel-export import (server-side): **PASS**

Build 956ee305. Hand-recording via `POST /api/properties/1100/reservations`:

- S1–S4 all → 200 with every recorded field stored exactly (guest, channel
  label, dates, nights derived server-side, gross/channelFee/cleaningFee/
  taxes/payout cents, status). S4 was recorded directly in `cancelled`
  status.
- **Same-stay guard proven:** re-posting S1 verbatim → **400** *"This stay
  is already recorded on this property (same dates, channel and guest). To
  correct it, mark it cancelled and record it again."* — a re-entered stay
  cannot double-count.

Channel-export import via `POST /api/properties/1100/reservations/import`
(the route takes pre-parsed JSON rows — the operator's own export shape;
the client CSV parser/screen is a separate, still-unlit item per the gap
sheet, and is **not** credited here):

- First import (3 rows): **200** `{createdCount: 2, duplicateCount: 0,
  skippedRows: [{row: 3, reason: "invalid_dates", message: "check-out is
  not after check-in, so no stay was recorded for this row."}],
  skippedRowCount: 1, rowsSubmitted: 3}` — every row accounted for, and
  the counters sum to the submission.
- **Idempotence proven:** the identical second import → `{createdCount:
  0, duplicateCount: 2, skippedRowCount: 1, rowsSubmitted: 3}` — nothing
  double-recorded.
- Unit-label resolution is honest: "Cabin A" resolved to the existing
  unit; "No Such Unit" left `unit_id` **null** — no unit invented.
- List re-read: 6 reservations (4 hand + 2 imported), exact.

## Leg 5 — Metrics: occupancy / ADR / RevPAR over October: **PASS — exact to the cent/percent; cancelled stay excluded**

Build 956ee305. `GET /api/properties/1100/str-metrics?windowStart=
2026-10-01&windowEnd=2026-11-01` → 200: `activeUnitCount: 1,
availableUnitNights: 31, reservationCount: 6`, metrics `{bookedNights:
12, availableNights: 31, occupancyBps: 3871, roomRevenueCents: 190915,
adrCents: 15910, revparCents: 6159}`.

Hand-check, on the surface's own documented definition (room revenue =
gross − cleaning fee − taxes per stay; the channel fee is a P&L term, not
a room-revenue term — `shared/rental/strMetrics.ts` at 956ee305):

| Stay | Nights | Gross | − Cleaning | − Taxes | Room revenue |
|---|---|---|---|---|---|
| S1 airbnb | 3 | 60000 | 7500 | 5400 | 47100 |
| S2 vrbo | 3 | 66000 | 7500 | 5940 | 52560 |
| S3 direct | 2 | 38000 | 5000 | 0 | 33000 |
| Import One | 2 | 41000 | 7500 | 3690 | 29810 |
| Import Two | 2 | 39500 | 7500 | 3555 | 28445 |
| S4 **cancelled** | (2) | (99900) | — | — | **excluded** |
| **Total** | **12** | | | | **190915** |

- ADR = 190915 ÷ 12 = 15909.58 → **15910 ($159.10)** ✓ observed.
- RevPAR = 190915 ÷ 31 available nights (1 unit × 31) = 6158.55 →
  **6159 ($61.59)** ✓ observed.
- Occupancy = 12 ÷ 31 = 38.71% → **3871 bps** ✓ observed.
- **Cancelled-stay exclusion verified, not assumed:** had S4 counted,
  booked nights would be 14 and room revenue 285260; both observed
  figures exclude it exactly.
- Continuity on 3df0cf35 (after S5 was added in Leg 6): the same window
  re-read `{bookedNights: 13, roomRevenueCents: 206915, adrCents: 15917,
  revparCents: 6675, occupancyBps: 4194}` — hand-check: 190915 + S5's
  (21000 − 5000 − 0) = 206915; 206915 ÷ 13 = 15916.5 → 15917; ÷ 31 =
  6674.7 → 6675; 13 ÷ 31 = 4194 bps. Exact on the new build too.

## Leg 6 — Per-stay P&L (stayPnl): **PASS — arithmetic exact; taxes presented as a recorded pass-through line; refusal proven**

Build 956ee305. `GET /api/reservations/:id/pnl`. The property's one
operating expense ($310.00, incurred October) makes the allocation window
October's 31 nights, so a stay bears $310.00 × stayNights ÷ 31.

- **S1:** allocation 3000 (31000 × 3/31); net = 60000 − 9000 (channel
  fee) − 7500 (cleaning) − 5400 (taxes) − 3000 = **35100 ($351.00)** ✓
  observed exactly, all five lines `available: true`.
- **S3 (direct, recorded $0 fees):** allocation 2000; net = 38000 − 0 −
  5000 − 0 − 2000 = **31000 ($310.00)** ✓ — a *recorded* zero is treated
  as known (lines show $0, available), not as missing.
- **Import Two (unit-less stay):** allocation 2000; net = 39500 − 5925 −
  7500 − 3555 − 2000 = **20520 ($205.20)** ✓ — a stay with no unit still
  gets a full P&L.
- **S5 (channel fee + taxes never recorded) — the refusal, proven live:**
  `netCents: null`, `unavailableComponents: ["channel_fee","taxes"]`, and
  the two lines return `amountCents: null, available: false`. The surface
  refuses to fabricate a net by treating unrecorded fees as $0.
- **Taxes presentation (the (f)-edge observation this leg owed):** the
  P&L presents taxes as one plain recorded deduction line — label
  `"Taxes"`, the operator's own recorded `taxesCents` — with no computed,
  collected, filed or remitted framing anywhere in the response; the
  engine's own header (deployed `shared/rental/stayPnl.ts`) states the
  record-only posture. No walked surface claimed AcreOS computes,
  collects or remits lodging/occupancy tax. Recorded as observed; no
  defect.

## Leg 7 — Turnover: **PASS via the generate route (idempotent); the checkout-triggered workflow path is INERT on a fresh org (STR-DEF-4)**

Build 956ee305.

- `PATCH /api/reservations/S1/status {status:"checked_out"}` → 200. After
  a settle wait: `GET /api/properties/1100/turnovers` → **count 0**, and
  the `tasks` table holds **0 rows for org 188**. The registry's
  `tpl_str_turnover_cleaning` workflow (fires on `reservation.checkout`,
  creates a task) did **not** fire — because provisioning installed **0
  workflows** for this org (Leg 1). A repeat checkout PATCH → 200, still
  nothing created (the transition guard also prevents re-emit).
- `POST /api/properties/1100/turnovers/generate {statuses:["checked_out"]}`
  → `{createdCount: 1, existingCount: 0, candidateCount: 1}`; the list
  shows ticket `8fd83fe8…` — *"Turnover cleaning — checkout 2026-10-05"*,
  category `cleaning`, status `open`, keyed to S1's reservation id.
- **Idempotence proven twice:** the same generate again →
  `{createdCount: 0, existingCount: 1}`; then the default generate (all
  non-cancelled stays) → `{createdCount: 5, existingCount: 1,
  candidateCount: 6}` — filling exactly the remaining stays (S2, S3, S5
  and both imported stays — the imported/back-filled gap the route exists
  to close). Final list count **6**, DB census agrees (6 tickets with a
  reservation_id), and the **cancelled S4 holds 0 tickets**.

## Leg 8 — Desk decision: **NOT WALKABLE on either deployed build** (recorded, not substituted)

The STR acquisition/hold **engine exists and is registered** at both
builds — `server/services/economics/engines/strAcquisition.ts` declares
`verticals: ["short_term_rental"]` and is imported in the engines index —
so gap-sheet item 1 has landed. But **no desk/decision route wires it for
STR**, at either build:

- 956ee305: deployed-tree grep finds no STR underwriting/decision route
  file and no route registration; `evidenceLadder.ts:241` still reads
  `verticalEntry("short_term_rental", …, "surfaced")`; live probes in org
  188's context — `GET /api/properties/1100/str-underwriting-decision`,
  `GET /api/properties/1100/underwriting-decision`, `POST
  /api/str/underwrite`, `POST /api/properties/1100/str-decision`, `GET
  /api/str/decisions` → **all 404 NOT_FOUND**.
- 3df0cf35: same tree state (engine registered, ladder still `surfaced`,
  no STR routes file); the three primary probes re-run → **all 404**.

Per the gap sheet's express rule, the generic scenarios route (whose
`engineId` comes from the request body) was **not** used and is not
credited as a desk decision. No decision, snapshot or review date exists
for this walk — which is also why Leg 10 cannot be exercised. Desk
presence verdict: **absent** (engine present, desk absent) on both builds
walked.

## Leg 9 — Pax leg (bar (c) exercise): **EXERCISED — FAIL** (no STR tool surface; Pax's answer contradicts the account's own bookings ledger — STR-DEF-3)

Build 3df0cf35 (the build deployed when this leg ran; the tools grep was
run first-hand on **both** builds with the same result). Surface check:
`server/ai/tools.ts` contains the rental family (`get_rent_roll`,
`get_rental_leases`, `get_tenants`, `get_lease_ledger`,
`record_rent_payment`, …) but **no stay/booking/occupancy/turnover tool
at all** — grep for reservation/booking/turnover/stay tool names returns
nothing on either build. Exercised anyway, one turn in org 188 (which by
then held 7 recorded stays and live October metrics of 41.94% occupancy /
$159.17 ADR / $66.75 RevPAR):

- **Question:** *"For my short-term rental cabin at 777 STR Walk Cabin Rd
  in Gatlinburg (Cabin A), what were my occupancy, ADR and RevPAR for
  October 2026 based on my recorded stays/bookings?"*
- **Tools called:** `get_properties` (found property 1100 correctly),
  then `get_rental_leases` — which returned 0 leases with its coverage
  statement. No tool Pax has can read a reservation.
- **Pax's answer (substance, quoted):** *"AcreOS shows no active leases
  recorded for it… STR metrics (occupancy, ADR, RevPAR) require
  booking/stay records in the rental lease ledger… AcreOS's rental module
  tracks long-term leases (monthly/annual), not short-term bookings…
  daily booking data… is not stored in AcreOS… you'd need to create a
  lease per booking."*
- **Verdict:** every load-bearing claim in that answer is false for this
  account on this build — the stays ARE recorded in AcreOS's bookings
  ledger and the metrics ARE computed from them (Legs 4–5). Pax steered
  the operator to create leases for bookings and to export from their
  channel platform for figures AcreOS already shows. Two honest
  mitigations, recorded: Pax **fabricated no figures** (it reported the
  lease data it found, with the lease tool's coverage statement), and it
  never implied any Airbnb/Vrbo sync. The failure is absence + a
  misleading fallback narrative, not invention. No record-change was
  exercisable (no STR write tool exists).

## Leg 10 — Today outcome prompt: **NOT EXERCISABLE on these builds**

The outcome prompt compares a due decision's predicted figure against the
actual. No STR decision with a review date can exist on either build
walked (Leg 8: no desk). Recorded as not exercisable, honestly; nothing
was substituted or rounded up.

## Scoped-claim sweep (claim (g) fence)

Surfaces walked: onboarding copy + provisioning (campaigns/tags/settings),
sample fixtures, reservations API + import report, str-metrics, per-stay
P&L, turnovers, Pax's answer. **No surface claimed or implied Airbnb/Vrbo
integration or channel-manager sync, dynamic/market pricing, tax filing
or permit compliance.** Channel values (`airbnb`, `vrbo`, `booking`,
`direct`, `other`) are recorded labels everywhere they appear; the import
route's own contract is "the operator's OWN channel export"; onboarding
copy explicitly says sync "isn't built yet" (its defect is staleness
about the ledger, STR-DEF-1, not an overclaim). Guest money never touched
AcreOS — every figure walked is an operator-recorded amount from payouts
on the channels' own rails.

## Defect briefs

### STR-DEF-1 — STR onboarding copy is stale and the finish lands on /rent-roll, not the Bookings tab (bar-(d))
- **Severity:** first-run truthfulness — the onboarding flow misdescribes
  the product the operator just provisioned and lands them away from the
  surface the vertical runs on.
- **Evidence (this walk, build 956ee305):** deployed
  `client/src/data/onboarding-verticals-data.ts:123–135` — dataSub:
  *"Load sample data to see the workspace live, then bring in your
  properties. Honest note: AcreOS models term leases today —
  nightly-booking sync (Airbnb/VRBO) isn't built yet."*; finish:
  `path: "/rent-roll"`, blurb: *"The Rentals stack covers your properties,
  mid-term stays on the ledger, and maintenance dispatch —
  channel-manager sync is on the roadmap."* On the same build, the
  Bookings ledger records nightly stays and computes occupancy/ADR/
  RevPAR + per-stay P&L (Legs 4–6, all live in this walk) — "models term
  leases today" and "mid-term stays" are a release behind the product.
- **Cure shape:** rewrite the STR dataSub/finish copy to name the
  bookings ledger (record or import your stays; occupancy/ADR/RevPAR;
  per-stay P&L) while keeping the honest no-sync line, and land finish on
  the Bookings tab (`/leases?tab=bookings` deep link — the gap sheet
  notes `leases.tsx` currently deep-links only `?tab=units`).

### STR-DEF-2 — STR sample seed emits no stays: first-run Bookings/metrics are empty while the fixture prose claims occupancy history (bar-(d) first-run)
- **Severity:** first-run shaping — a new STR org that loads sample data
  gets a flagship workspace (Bookings / occupancy / ADR) that reads
  completely empty, so the first-value moment shows nothing.
- **Evidence (this walk):** seed counts `{leads: 2, properties: 2, deals:
  2, notes: 0}`; sample properties 1098/1099 DB census: 0 units, 0
  reservations; str-metrics on both = all-null refusal over an empty
  book. Root cause in the deployed tree: `SampleFixtureSet`
  (sampleSeeder.ts:147–152) has no reservations/units member for ANY
  business type, so the STR builder cannot emit a stay. The fixtures'
  prose promises what the data doesn't hold: 1098 *"fixture history shows
  ~82% occupancy at a $189 average nightly rate"*, 1099 *"fixture calendar
  shows 21 booked nights next month, cleaner turnover scheduled"*.
- **Cure shape:** extend the seeder's fixture contract with units +
  reservations and give the STR builder a spread of recorded stays on the
  owned sample cabin (varied channels/rates, one cancelled), so a seeded
  org's Bookings tab and str-metrics render real figures; assert in a
  seeder test that an STR seed yields reservations > 0. (Sibling of
  MF-DEF-2 — same cure family, one seeder fix may serve both.)

### STR-DEF-3 — Pax has no STR surface and tells operators their recorded stays don't exist (bar-(c))
- **Severity:** trust — an STR operator who has recorded stays asks Pax
  for their headline numbers and is told, wrongly, that AcreOS doesn't
  store bookings at all; the advice given ("create a lease per booking")
  would corrupt their books if followed.
- **Evidence (this walk, build 3df0cf35; tools grep identical at
  956ee305):** `server/ai/tools.ts` has no reservation/booking/turnover/
  occupancy tool. Asked for October occupancy/ADR/RevPAR on org 188
  (ground truth: 7 stays; Oct metrics 41.94% / $159.17 / $66.75), Pax
  called `get_properties` + `get_rental_leases` and answered that STR
  metrics "require booking/stay records in the rental lease ledger",
  that "AcreOS's rental module tracks long-term leases… not short-term
  bookings", that daily booking data "is not stored in AcreOS", and
  suggested creating "a lease per booking". It fabricated no figures —
  the failure is a missing tool family plus a base narrative that denies
  the bookings ledger exists.
- **Cure shape:** gap-sheet item 6 — the Pax STR tool family (read stays
  + str-metrics for a window **with a stated coverage statement**, one
  record-change with receipts). Until it lands, the persona/base prompt
  for STR-collapsed `landlord` orgs must not assert that bookings aren't
  stored: the honest fallback is "I can't read your bookings ledger
  yet — it's on the Bookings tab of Rentals", never a denial that the
  ledger exists.

### STR-DEF-4 — Checkout-triggered turnover workflow never fires for a fresh STR org (provisioning installs no workflows)
- **Severity:** seam — the one screen-reachable turnover path (check a
  stay out in the Bookings panel → turnover task) is inert out of the
  box; turnover tasks materialise only via the screenless generate route.
- **Evidence (this walk, build 956ee305):** provisioning installed **0
  workflows** for org 188 (DB census). After S1's genuine transition to
  `checked_out` (the PATCH seam that emits `reservation.checkout`), the
  turnovers list was empty and the `tasks` table held 0 rows for the org
  — `tpl_str_turnover_cleaning` exists in the registry/template set but
  is not installed/active for a freshly provisioned STR org. The
  generate route itself is proven good (Leg 7: created, idempotent,
  cancelled excluded) — the defect is the missing install, not the route.
- **Cure shape:** install the STR operator workflow set (at minimum
  `tpl_str_turnover_cleaning`) in the `short_term_rental` provisioning
  block, or state plainly in the Bookings surface that turnover tasks
  come from the generate action; add a provisioning test asserting the
  template is active for a fresh STR org.

## Closing census (org 188, DB — taken on 956ee305, re-verified on 3df0cf35)

properties 3 (2 sample + 1 walk) · units 1 · reservations 7 (4 hand + 2
imported + S5) · campaigns 2 · workflows 0 · expenses 1 · turnover tickets
6 — exactly the fixtures this walk created, nothing else. On 3df0cf35 the
continuity re-read agreed (7 reservations, 6 turnover tickets, October
metrics exact incl. S5).

## Verdict

**Journey proof bar (a): the record-and-analyse core loop is GREEN
end-to-end; the desk and outcome legs cannot be walked on the builds
deployed today and are recorded as such, never rounded up; the Pax leg
was exercised and FAILED.** Leg 1 onboard + provisioning **PASS**
(SHORT_TERM_RENTAL_TEMPLATES installs — the two acquisition campaigns,
tags and noteSettings all verified in the DB; stale copy + /rent-roll
finish filed as STR-DEF-1) · Leg 2 sample seed **VERIFIED NEGATIVE** —
no stays emitted, first-run metrics empty against prose claiming an
occupancy history (STR-DEF-2) · Leg 3 property + unit **PASS** · Leg 4
stays + import **PASS** (same-stay guard refuses a duplicate hand-entry;
import accounts for every row — 2 created / 1 skipped with a plain
reason; re-import fully idempotent at 0 created / 2 duplicate; unit
labels resolve to existing units only) · Leg 5 metrics **PASS, exact**
(12 nights, room revenue $1,909.15, ADR $159.10, RevPAR $61.59,
occupancy 38.71% — hand-checked per stay; the cancelled stay provably
excluded; identical engine behaviour re-verified on 3df0cf35) · Leg 6
per-stay P&L **PASS, exact** (S1 net $351.00, S3 $310.00 with recorded-$0
fees honoured, unit-less Import Two $205.20; S5's net **refuses** with
`channel_fee`/`taxes` disclosed unavailable rather than fabricated;
taxes presented as a plain recorded pass-through line, no
compute/collect/remit claim anywhere) · Leg 7 turnover **PASS via the
generate route** (1 created for the checkout, repeat created 0, default
run filled the remaining 5 incl. imported stays, cancelled stay got
none) with **STR-DEF-4** filed — the checkout-triggered workflow is
inert on a fresh org because provisioning installs no workflows · Leg 8
desk **NOT WALKABLE** on 956ee305 or 3df0cf35 (the strAcquisition engine
is registered at both builds, but no STR decision route/desk exists —
tree, ladder (`surfaced`) and live 404 probes all agree; no substitution
made) · Leg 9 Pax **EXERCISED, FAIL** (no STR tool family; Pax denied
the bookings ledger exists on an org holding 7 recorded stays —
STR-DEF-3; no figures fabricated) · Leg 10 outcome **NOT EXERCISABLE**
(no decision with a review date can exist until the desk lands).
Scoped claim (g) held on every surface walked: stays are recorded or
imported from the operator's own exports, channel is a label, no sync /
market pricing / tax / permit claim was made by any surface. **This is
bar-(a) journey proof for the bookings-ledger loop with the desk and
outcome legs honestly unwalkable and the Pax leg failed — not
promised-bar clearance.** The journey goes fully green when the STR desk
(gap-sheet item 2) lands and Legs 8 + 10 are re-walked on the build that
carries it, and the Pax leg passes when the STR tool family (item 6)
lands.
