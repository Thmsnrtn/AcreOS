# Journey walk — Buy-and-Hold, full journey end-to-end (bar (a)) — record landed 2026-12-03

**What this record is:** the in-repo landing of the Buy-and-Hold journey
proof, composed — and labelled as composed — from three first-hand fleet
records, each transcribed or quoted from its named source so an auditor can
verify every block against the original:

1. **The org-146 harness re-walk (2026-11-26, build `7610217b` / Fly v196)** —
   transcribed verbatim below from
   `hidden_files/journey-walk-buy-and-hold-2026-11.md` (its "HARNESS RE-WALK"
   section through the Dec-1 quota exercise appended to the same file). One
   fresh dedicated org (146, "BHWALK-20261126 Rentals Co"), one build:
   activation → property → underwrite (decision 20, review date 2026-12-17)
   → units/tenants/leases → scheduler-generated charges A/B/C ($1,500 /
   $1,200 / $900) → late-rent trigger (fired exactly once) → both typed
   Stripe refusals → Pax exercise with receipts (6 of 7 tools live; the
   seventh, `generate_scheduled_rent_charges`, discharged by the Dec-1 quota
   exercise transcribed at the end) → `rent.received` observed live. Its
   Stripe payment legs were STAGED at walk time (hosted acts), not claimed.
2. **The staged payment legs' completion (2026-11-30) + independent censuses
   (2026-12-01)** — quoted in the Completion Addendum after the transcription:
   org 146's hosted onboarding completed, account `acct_1Ufy22GzItRjTrC1`
   verified enabled, the three hosted sessions paid ($1,500 / $700 / $900),
   and two independent first-hand censuses (seat 832's pack pre-work and seat
   1900's cross-check) agree: org 146 November charges 3 rows / 360,000¢, the
   $900 payment allocated to lease C's charge with balance → 0, Stripe side
   exactly 3 charges / $3,100 (the ledger's fourth row is the Pax-recorded
   $500 ACH) — i.e. every org-146 charge settled, on the landlord's own
   account only.
3. **The current-build rent-loop re-proof (2026-12-03)** — the repo's own
   Stripe BH smoke suite executed end-to-end on merged main `9821aac1`
   (run 47061744978, org 154 fixture state): B1 full payment, B2 partial
   50,000¢ with exact 70,000¢ remainder, B3 remainder posted by the webhook
   alone, VERIFY-ALL PASS (fleet record
   `hidden_files/seat-postmerge-1007-record-2026-12.md`; scored in scorecard
   Entry 38).

**Continuity:** the same seven legs were first walked green end-to-end on
org 110 (2026-11-18/19, charges A/B/C, four payments / $3,600, webhook-only
posting + signed-redelivery idempotency, pay-after-late, partial payment) —
the org-110 sections of the same source file; the org-146 re-walk was scoped
in the tracker as the one-org/one-build harness re-walk of that journey.

**Honest scope, stated plainly:** no single run covers every leg on one
org on one build. The org-146 walk is one org / one build for every leg it
executed; its payment legs completed on the same org four days later as
hosted browser acts (the build serving those acts is not pinned in the
source records beyond the dates) and were independently censused the next
day; the rent loop was additionally re-proven end-to-end by the in-repo
smoke harness on main `9821aac1` (2026-12-03). This record claims the
journey walked end-to-end across those named orgs/builds/runs, each leg's
observed result in its named source — and does **not** claim a strict
single-run, single-org, single-build execution. Defects found across all
three sources: **none** (every refusal encountered was a designed fence).

**Environment:** STAGING only. No real money (Stripe TEST mode throughout;
payments settle to the walk orgs' own connected TEST accounts only), no
real mail (all people are `@example.test` fixtures).

---

# HARNESS RE-WALK — the full Buy-and-Hold journey on staging, ONE fresh org / ONE build (2026-11-26)

**Walker:** WALK-BH lane (subagent), Thu 2026-11-26 ~03:18 ET start.
**Task:** discharge the owed in-repo-form harness re-walk for buy-and-hold —
proof maintenance on the current build, in the pattern of the Wholesale
2026-11-26 re-walk (org 145). Buy-and-hold was proven 2026-11-19 (org 110,
7 legs, four test payments totalling $3,600 on the landlord's own Stripe
account, no custody) and is core; the gap sheet
(`step0-gap-sheets/buy_and_hold.md`) records bar (a) as MISSING in its
in-repo form because that walk covered only the P3-3 rent loop in a
COO-side record, the front half (onboard → underwrite → setup) was never
walked as a stranger journey, Pax wiring was then absent, and the
`rent.received` mesh emit was code-proven only. This re-walk runs the
FULL journey on ONE fresh org: onboard → property → rental underwrite
(decision w/ review date) → units/tenants/leases → fixture workflow for
`rent.received` → scheduled charges (the deployed rent cycle) → late-rent
trigger → Pax exercise (reads + one record-change, inside the fresh
org's 5-turn Free budget) → Stripe connect + both typed refusals →
payment legs (see staging note below) → Finance/rent-roll reads.
**Build walked:** staging serves main
`7610217be295e5a053fe08eb79ce09d2c68d9b7b`, Fly release **v196** —
verified first-hand by this lane BEFORE any walk step: (a) Fly Machines
API — web machine `7815642c33e248`, state `started`, image
`registry.fly.io/acreos-staging:deployment-01M8AG7FY4KFS2GM9SF2Y8PVXM`,
GH_SHA label `7610217be295e5a053fe08eb79ce09d2c68d9b7b`,
`fly_release_version: 196`; (b) unauthenticated api.github.com read of
`branches/main` — same SHA ("Buy-and-Hold BH: cure BH-DEF-1 … (#808)").
Staging serves exactly current main; no build divergence.
**Method:** the established in-machine pattern (Fly Machines exec on
`7815642c33e248`, E2E persona + CSRF double-submit, the app's own `pg`
for read-only DB cross-checks, the deployed `runRentCycle` entry point
for the scheduler leg — the exact function the daily job runs). Scripts:
`~/workspace/scratch/bh-walk-20261126/`. The E2E token is read from the
machine env, never printed.
**Staging discipline:** ONE fresh dedicated org for the whole walk —
"BHWALK-20261126 Rentals Co", persona `walkbuyandhold20261126`,
`buy_and_hold` profile. Org 110's fixtures are read-only history: never
read for content, mutated, or deleted. ZERO real money (Stripe TEST
mode only; payments only on the org's own connected TEST account),
ZERO real mail (all people are `@example.test` fixtures; the fixture
workflow carries a notification action only, no email action).
**Browser-act staging (disclosed up front, the established B&H/Land
pattern):** two act classes in this journey are hosted-page acts this
lane cannot perform — (1) Stripe TEST-mode hosted onboarding for the
new org's product-created Standard account (API completion is
disproven: platform-key writes to a Standard account return 403
`oauth_not_supported`, recorded 2026-11-19), and (2) hosted-checkout
test-card payments (no API route exists; disproven three ways in the
2026-11-19 re-walk). Those legs are executed as far as this lane can
take them and then STAGED with exact identifiers for the parent's
browser lane; nothing staged is claimed as proven.
**Pax budget plan (5-turn Free allowance, per the Wholesale finding):**
T1 rent roll + leases reads · T2 lease ledger + underwriting decision
reads · T3 the record-change (`record_rent_payment`, $500 partial on
lease B — money the landlord received on their own rails; records only,
charges nothing; its post-commit `emitRentReceived` is also this walk's
`rent.received` observation path, via the fixture workflow) · T4
tenants read (PII-scoped) · T5 lease-B ledger re-read (post-payment
balance through Pax). Anything the quota refuses is recorded
UNEXERCISED-quota, never rounded up.

_Walk executed 2026-11-26 ~03:22 ET onward — phases and verdict below._

### Phase 1 — Activation, property, underwrite, fixtures (executed 2026-11-26 ~03:22–03:24 ET, in-machine 08:22–08:24Z)

**Walk org: 146** — "BHWALK-20261126 Rentals Co" (persona
`walkbuyandhold20261126`, `buy_and_hold`). Scripts:
`~/workspace/scratch/bh-walk-20261126/` (`phase1-setup.mjs`,
`phase1b`, `phase1c` + outputs).

- **Activation: PASS.** Fresh persona `needsOnboarding: true` →
  `PATCH /api/organization` 200 → `POST /api/onboarding/provision
  {businessType:"buy_and_hold"}` 200 (`provisioned: {campaigns: 2, tags:
  [SFR, duplex, triplex, multi-family, STR potential, cash flow,
  value-add]}`, `organizationUpdated: true`) → `PUT /api/me/persona
  {persona:"landlord"}` 200 → `POST /api/onboarding/complete
  {seedSampleData:false}` 200 → `needsOnboarding: false`; org re-read:
  `onboardingCompleted=true`, `onboardingData.businessType="buy_and_hold"`,
  no sample data. `GET /api/health` 200 `degraded` (the known
  redis-unconfigured steady state).
- **(d-iv) Provisioning census — the gap sheet's open item, answered
  first-hand on this build:** immediately after provisioning,
  `GET /api/workflows` → **200, count 0** and the DB census agrees
  (`workflows` for org 146 = **0 rows**), while campaigns = **2**. So on
  7610217b, buy_and_hold provisioning installs campaign templates and
  tags but **no landlord workflow templates** — the
  `tpl_landlord_rent_received_receipt` workflow is NOT installed for a
  stranger org (same observation as org 110 in 2026-11). This is why
  the `rent.received` observation below uses a walk-created fixture
  workflow, and it is carried as a (d) finding, not silently worked
  around. (`GET /api/onboarding/checklist` → 404 from this seat; the
  checklist surface was not further pursued — recorded as unobserved,
  not as a defect.)
- **Property: PASS (one disclosed retry).** First attempt 400 —
  `sizeAcres` must be a string (the same validation the 2026-11-18
  walk hit); retry with `"0.25"` → property **1064**, "226 BH Walk Way",
  Houston TX, APN `BHWALK-20261126-001`, yearBuilt 2001.
- **Underwrite (the front half never walked before): PASS.**
  `POST /api/buy-and-hold/underwrite` → 200, **decision 20** citing
  **scenario 14**; DB-verified: `strategy_pack_id="buy_and_hold"`,
  `kind="offer"`, `choice="acquire"`, `review_due_at`
  **2026-12-17T08:23:23Z** (21 days out — the ≥14-day review offset).
  Frozen `rental_acquisition` metrics on the walk's inputs ($185,000
  price, $1,500/mo rent): `cap_rate` **0.0661**, `cash_on_cash`
  **0.0211**, `annual_noi` **1,223,700¢**, `monthly_cash_flow`
  **9,664¢**, `annual_debt_service` 1,107,732¢. (The engine also emits
  a `dscr` metric as arithmetic on the operator's inputs; no DSCR
  claim is made — the scoped-claim fence in the gap sheet stands.)
- **Units / tenants / leases: PASS.** Units A/B/C created through
  `POST /api/rentals/properties/1064/units` (201s); tenants Alpha/Beta/
  Gamma through `POST /api/tenants` (201s, `@example.test`); leases
  through `POST /api/leases` (201s), DB-verified ACTIVE with exact
  rents: **A** `a10f8476-0993-4908-8769-8ceeee78661b` $1,500.00 due day
  26 · **B** `8aee6646-3ee4-4881-8324-25815c236458` $1,200.00 due day 26
  · **C** `a3cf5efd-f8d1-415e-a68a-822149d4ecb1` $900.00 due day 1 (the
  late leg). Pre-cycle `rent_charges` for org 146 = **0** — nothing
  generated by hand.
- **Walk-mechanics disclosure:** the phase-1b script was accidentally
  executed twice by this lane (a send-retry re-ran it), creating a
  duplicate property (1063) with its own units/leases and decision 19.
  The duplicates were this walk's own fixtures on its own org; they
  were deleted in full (lease_tenants, leases, units, decision 19,
  property 1063 — DB-verified after: exactly property 1064, leases
  A/B/C above, decision 20). One orphaned scenario row from the first
  run remains uncited in the DB; it is referenced by nothing. No other
  org's data was touched.

### Phase 2 — Fixture workflow, scheduler, late-rent trigger (executed 2026-11-26 ~03:25 ET, in-machine 08:25Z)

- **Fixture workflow for the `rent.received` observation: created
  through the product.** `POST /api/workflows` → **201**, workflow **1**
  ("BHWALK-20261126 rent.received observer"), `trigger:
  {event:"rent.received"}`, `isActive: true`, ONE action —
  `send_notification` (in-app only; no email action, so the observation
  leg can send nothing to anyone). API list + DB read-back agree.
- **Scheduler (Leg 2 form): PASS.** The deployed `runRentCycle` (the
  daily job's own entry point, invoked in-machine as in 2026-11):
  - **Run 1** (08:25:14Z): org 146 — `leasesConsidered: 3, inserted: 3,
    insertedTotalCents: 360000`; platform totals `chargesInserted: 3,
    lateScanned: 1, lateFindings: 1, latePublished: 1,
    posturesFlipped: 1, errors: 0`. (The platform sweep also visited
    org 110 and inserted 0 there — the cycle is a platform job by
    design; org 110's fixtures were not altered.)
  - **Run 2** (08:25:26Z): `chargesInserted: 0, latePublished: 0,
    posturesFlipped: 0` — idempotent; the late trigger did not re-fire.
- **Charges, DB + API in agreement:** A `7d83bc18-c203-4ff7-8454-3ad922cbc66c`
  $1,500.00 due **2026-11-26** posture `ok` · B
  `db0cbea8-9446-4ed5-a749-9e75323cfbd6` $1,200.00 due **2026-11-26**
  posture `ok` · C `e0d5cd13-adbe-482a-8144-727f2bafeb06` $900.00 due
  **2026-11-01** posture **`late`**. Lease-ledger API totals match per
  lease. `GET /api/rent/aging`: `current` 2 charges / $2,700.00,
  `d1_30` 1 charge / $900.00 (charge C, `legal_posture: "late"`).
  `GET /api/rent-roll/occupancy`: 3 rentable units, 3 occupied, 100%.
- **Late-rent trigger (Leg 6 trigger half): PASS.** Lease C (TX, grace
  2 days) fired exactly once in run 1 — the cycle's own log records
  `[event-mesh] Published rent:late on rent:late
  (57a14721-ebce-43be-8ba5-1248fbe1271e)` with `latePublished: 1` and
  the posture flip on charge C; run 2 published 0. (The mesh-row DB
  census uses a different column layout than this lane first queried;
  the census is re-run in the post-Pax verification with the correct
  columns and recorded there.)

### Phase 3 — Pax exercise (executed 2026-11-26 ~03:26 ET, in-machine 08:26Z)

Through `POST /api/ai/chat` (after `POST /api/pax/acknowledge-disclosure`
→ 200; model `anthropic/claude-haiku-4.5`; each turn's own `toolCalls`
are the receipts — script `phase3-pax.mjs`, full output in the lane's
scratch). Planned to the fresh org's **5-turn Free budget**,
highest-value first:

| Turn | Tool(s) called | Receipt |
|---|---|---|
| T1 rent roll + leases | `get_rent_roll`, `get_rental_leases` | **PASS** — both success; 3 units / 100% occupied, $3,600 open, $900 overdue (Unit C); coverage statement present in both tool results and honoured in Pax's answer (RW-D) |
| T2 ledger + decision | `get_lease_ledger`, `get_rental_underwriting_decision` | **PASS** — both success; lease B ledger $1,200 charged / $0 paid; decision 20 read back with choice `acquire`, review date 2026-12-17, frozen metrics (cap rate 6.6% in Pax's answer); the decision tool's coverage line states "not a lender determination and carries no DSCR or screening claim" |
| T3 record-change | `record_rent_payment` | **PASS** — success; payment `22a3ac40-8467-419d-b19a-09339c4a4fe7`, $500.00 ACH received 2026-11-26 on the landlord's own rails (reference `BHWALK-PAX-500`), allocated $500.00, unapplied $0, `isPartial: true`, charge B balance → **$700.00**; the tool's own message: "AcreOS charged nothing and holds nothing" |
| T4 tenants | `get_tenants` | **PASS** — success; the three fixture tenants read back through the PII-scoped tool, coverage statement present (names/contact as recorded; no screening/DOB/ID) |
| T5 ledger re-read | `get_lease_ledger` | **PASS** — success; lease B balance $700.00 open, confirmed through Pax after the record-change |

- **UNEXERCISED-quota (named, not rounded up):**
  `generate_scheduled_rent_charges` — the family's seventh tool — was
  not exercised through Pax: the 5-turn budget was spent on the five
  turns above, by design. Its underlying function is proven in this
  same walk by the deployed cycle runs (Phase 2, charges generated
  exactly and idempotently); the tool itself is code-present at
  7610217b (`server/ai/tools.ts`) but carries no Pax receipt here.
- **Effects verified independently (Phase 4, DB + API):** payment row
  `22a3ac40…` — amount 50000, allocated 50000, unapplied 0,
  `is_partial` true, method `ach`, reference `BHWALK-PAX-500`,
  `stripe_payment_intent_id` null (correct: no Stripe object exists
  for a payment recorded from the landlord's own rails); allocation
  row balance_before 120000 → balance_after **70000**; charge B DB
  `paid_cents 50000 / balance_cents 70000`; lease-B ledger API totals
  agree (120000 / 50000 / 70000); `GET /api/rent-ledger/summary` →
  paymentsCount **1**, totalCents **50000**, tenantCents 50000.

### The `rent.received` observation — **OBSERVED LIVE** (the standing honest limit is closed)

The Pax-recorded payment's post-commit emit fired the fixture
workflow. First-hand evidence, DB read-backs:

- `workflow_runs` **id 1** (workflow 1, the walk's fixture): status
  **`completed`**, `started_at 2026-11-26T08:26:44.906Z` (22 ms after
  the payment row's `created_at` 08:26:44.880Z); `trigger_data.event =
  "rent.received"`, `entityType "property"`, `entityId 1064`, payload
  `{paymentId: "22a3ac40…", leaseId: <B>, rentAmount: 500, ytdPaid:
  500, tenantName: "BHWalk TenantBeta", propertyAddress: "226 BH Walk
  Way", rentPeriodLabel: "November 2026", lateFeeApplied: false,
  nextDueDate: null}` — the real payload fields, bound correctly.
- Execution log: the `send_notification` action **completed**,
  `notificationSent: true`; `notifications` row **19050** carries the
  interpolated message "BHWALK rent received observed: 226 BH Walk Way
  $500".
- **Exact scope of this proof, stated plainly:** the emit was observed
  on the Pax `record_rent_payment` path, which calls the same
  post-commit `emitRentReceived` (server/services/rentalEvents.ts)
  that the Stripe posting rule calls (server/services/rental/
  rentCollection.ts). What remains unobserved on THIS build is the
  emit on a Stripe-posted payment specifically — that observation
  rides with the staged payment legs below (the verify-post lane
  should re-check `workflow_runs` after the Stripe payments post;
  the fixture workflow is still active on org 146). The 2026-11-19
  record's limit — "not independently observed" in any form — no
  longer stands.

### Phase 5 — Stripe connection + refusals (executed 2026-11-26 ~03:2x ET, in-machine 08:2xZ)

- **Mesh census (org 146):** exactly **1** row — `event_mesh_events`
  id **3667**, channel/event `rent:late`, priority **3**, publisher
  `rent-cycle`, payload `{chargeId: e0d5cd13…, leaseId: <C>, dueDate:
  "2026-11-01", daysPastDue: 25, graceDays: 2, outstandingCents:
  90000, dedupeKey: "rent-late:e0d5cd13-adbe-482a-8144-727f2bafeb06:2026-11-01"}`.
  One firing across both cycle runs — the trigger's dedupe holds.
- **Connection through the product: PASS (to the hosted boundary).**
  `POST /api/stripe/connect/link` → 200, Standard account
  `acct_1Ufy1zGuviQ5qGPi` created and saved as integration **217**;
  `GET /api/stripe/connect/status`: `isConnected: true`,
  `chargesEnabled: false`, `detailsSubmitted: false`, requirements =
  TOS acceptance outstanding — the same posture as org 110 before its
  hosted onboarding.
- **Refusal `processor_charges_disabled`: PASS.** Checkout on lease A
  → **400**, verbatim: *"Your connected Stripe account isn't cleared
  to take charges yet — Stripe still needs some details. Finish
  onboarding in Settings → Billing (/settings#billing)."*
- **Refusal `processor_not_connected`: PASS.** The walk deleted its
  OWN integration row (217) and retried → **400**, verbatim: *"You
  haven't connected a payment processor yet, so there's no account
  for this money to land in. AcreOS never collects your customers'
  payments into its own account. Connect your Stripe account in
  Settings → Billing (/settings#billing) and card acceptance turns on
  immediately."* After both refusals: `rent_payments` for org 146 =
  **1** (the Pax-recorded payment only) — the refusals recorded
  nothing and fell back to nothing.
- **Connection restored through the product:** `POST
  /api/stripe/connect/link` → 200, new Standard account
  **`acct_1Ufy22GzItRjTrC1`** (integration **218**, the org's current
  account), status re-read confirms it (`chargesEnabled: false`, TOS
  outstanding). This is the account the staged onboarding act below
  completes.

### STAGED — the hosted acts this lane cannot perform (NOT executed, NOT claimed)

For the parent's browser lane, in order (test card 4242 4242 4242
4242, any future expiry / any CVC; Stripe TEST mode throughout):

1. **Complete Stripe TEST-mode hosted onboarding** for org 146's
   connected account — the account `GET /api/stripe/connect/status`
   reports at the time (currently `acct_1Ufy22GzItRjTrC1`,
   integration 218; mint a fresh link via `POST
   /api/stripe/connect/link` in org 146's persona context or Settings
   → Billing, and onboard whichever account the status read then
   reports). Done when the status read shows `chargesEnabled: true`
   with empty requirements.
2. **Leg 3 (collection, full):** mint `POST
   /api/leases/a10f8476-0993-4908-8769-8ceeee78661b/rent-checkout {}`
   ($1,500.00) and pay the hosted session in the browser.
3. **Leg 5/7 remainder (webhook-only):** mint `POST
   /api/leases/8aee6646-3ee4-4881-8324-25815c236458/rent-checkout
   {amountCents: 70000}` (lease B's remaining $700.00 — the $500
   partial already stands recorded via Pax) and pay it in the
   browser; **do NOT call verify** — the posting must be attributable
   to the Connect webhook alone; then the verify-post lane runs the
   signed-redelivery exactly-one-payment assertion.
4. **Leg 6 pay-after-late:** mint `POST
   /api/leases/a3cf5efd-f8d1-415e-a68a-822149d4ecb1/rent-checkout {}`
   ($900.00, charge in posture `late`) and pay it in the browser.
5. **Verify-post (in-machine, after the payments):** per-session
   payment rows keyed to the exact PIs; charge A → $0, charge B →
   $0, charge C → $0 with posture `late` → `ok`; every charge settled
   on the landlord's account and **absent on the platform account**
   (`resource_missing`) — the no-custody read the Land walk's form
   uses (200 on connected / 404 on platform); `workflow_runs` census
   for the Stripe-path `rent.received` observation; final ledger
   summary (expected paymentsCount 4 / totalCents 360000 across the
   Pax-recorded $500 + the three Stripe payments $1,500 + $700 +
   $900).

Until those acts run, the Stripe payment legs on THIS build stand at:
session creation **blocked by design** at the charges-disabled fence
(proven above), payment/posting/settlement **proven on the prior
build** (org 110, 2026-11-19, four payments / $3,600) and **staged**
here — not re-proven. Nothing in this section upgrades them.

### (d) onboarding ride — outcome: RIDES, in the form stated

The gap sheet's (d) proof form (CJ-expansion: a stranger can start,
work, and finish the vertical's core job in one org) rides inside
this walk: one fresh dedicated org, stranger-shaped persona,
activation → property → underwrite-with-review-date → units/tenants/
leases → scheduled charges → late path → Pax working the same objects
→ Stripe connection and its refusals — end-to-end on one build, with
these item-level results:

- (i) **Stripe hosted-onboarding step:** the product side behaves as
  the gap sheet's assessment requires — the pre-link route creates
  the account and the post-return state is the typed
  `processor_charges_disabled` refusal with honest copy (proven
  above). The hosted step itself is external; the EIN-mask friction
  detail remains **UNVERIFIED** (no EIN surface was encountered from
  this seat; the status read shows only TOS acceptance outstanding
  on the product's view).
- (ii) **W-01 card status: UNVERIFIED from this seat** — whether
  `buy_and_hold` renders as an onboarding choice card is a client-UI
  fact; the walk provisioned through the E2E persona API path. The
  API-side facts are proven (provision 200, persona 200, complete
  200, no sample data).
- (iv) **Templates/fixtures: ANSWERED first-hand** — provisioning
  installs 2 campaign templates + buy-and-hold tags but **zero
  workflows** (Phase 1 census): the landlord workflow templates do
  NOT install on a stranger org on this build. Carried as a (d)
  finding for the coordinator queue (founder call 3 in the gap
  sheet: default-on drafts vs opt-in), not filed as a walk defect —
  the walk's own fixture workflow was created through the product's
  workflow API in one call.
- (v) **Rent-roll import as first-value path: NOT walked** — the walk
  entered units/tenants/leases directly; the import route
  (`routes-rent-roll-import.ts`) remains unexercised on staging.

### Defects found — **NONE**

No product defect was found by this re-walk. Every refusal encountered
was a designed fence behaving as documented (property `sizeAcres`
string validation — the same first-attempt correction the 2026-11-18
walk recorded; both Stripe refusals; the charges-disabled fence at
session creation). Non-defect items carried: (1) provisioning installs
no landlord workflow templates (above, (d-iv) — a first-run shaping
item with a founder call attached, already named in the gap sheet);
(2) `generate_scheduled_rent_charges` carries no Pax receipt on this
org (5-turn budget, named above); (3) this lane's own duplicate-run
cleanup (Phase 1 disclosure).

### Re-walk verdict — org 146, build 7610217b (Fly v196)

- **Activation: PASS** · **Front half (property → underwrite decision
  20 w/ 2026-12-17 review date → units/tenants/leases): PASS** — the
  half of the journey the 2026-11-19 walk never covered, now walked
  on a fresh org. · **Scheduler: PASS** (exact amounts/dates,
  idempotent rerun) · **Late-rent trigger: PASS** (fired exactly
  once, mesh event 3667, correct grace arithmetic, posture flipped,
  no re-fire) · **Refusals: PASS** (both typed refusals verbatim,
  zero recorded, no platform fallback) · **Pax (c): PASS within the
  5-turn budget** — 6 of 7 BH tools exercised live with toolCall
  receipts (rent roll, leases, lease ledger ×2, underwriting
  decision, tenants, and the `record_rent_payment` record-change,
  effects DB-verified); `generate_scheduled_rent_charges` named
  UNEXERCISED-quota · **`rent.received`: OBSERVED LIVE** (workflow
  run 1 completed, payload + notification verified — via the Pax
  record path's post-commit emit; the Stripe-path observation rides
  with the staged legs) · **Stripe payment legs (3 / 5 / 6-pay /
  7-Stripe-half): STAGED** — blocked at the designed charges-disabled
  fence pending the parent's hosted-onboarding + hosted-checkout
  acts, staged above with exact ids; the same legs stand proven on
  the prior build (org 110, 2026-11-19).
- **The owed harness re-walk is DISCHARGED for every leg executable
  from this seat**, with the hosted acts staged in the established
  form. The journey on the current build is green up to the Stripe
  hosted boundary and continuous with the 2026-11-19 green verdict
  beyond it; it is NOT claimed green end-to-end on 7610217b until
  the staged payments post and the verify-post assertions run.

### Proof-form statement (promised bar (a), stated honestly)

This record is a **COO-side record** in
`hidden_files/journey-walk-buy-and-hold-2026-11.md` — it is **not** an
in-repo `docs/evidence/` record. Buy-and-hold has no
`tests/journey/specs/` spec (the harness specs cover notes, tax, and
wholesale only), so this walk was executed with the established
in-machine walk scripts (`~/workspace/scratch/bh-walk-20261126/`)
rather than the `runWalk` harness: in (a)-form terms, the evidence
satisfies the *substance* of bar (a) for the legs above — full
journey walked on staging on a fresh dedicated org, ET timestamps
(2026-11-26 ~03:22–03:2x ET), deployed build identified first-hand
(7610217b / Fly v196; staging's `/api/version` returns
`{"sha":"unknown"}`, the standing limitation — build attribution
rests on the Fly image GH_SHA label), per-step observed results —
**except the in-repo location**: an integrator still owes the
`docs/evidence/` landing of this record (or an in-repo harness spec +
run for buy-and-hold) before bar (a) can be scored MET in its full
form, and the staged Stripe payment legs must post first for the
record to read green end-to-end on this build. For (d): the
CJ-expansion/onboarding proof rides inside this walk in the form
stated in the (d) section above (W-01 card rendering, the hosted
onboarding's EIN detail, and rent-roll import named UNVERIFIED /
NOT walked from this seat). For (c): the Pax read paths and one
record-change path are exercised with receipts in this same org on
this same build; `generate_scheduled_rent_charges` is named
UNEXERCISED-quota. No other bar item is claimed by this walk.


---

## Quota-retry ride-along — 2026-11-26 (PAX-RIDEALONG lane)

- **Target:** org 146 ("BHWALK-20261126 Rentals Co") — exercise `generate_scheduled_rent_charges` through Pax (POST /api/ai/chat), the tool left unexercised under the walk's 5-turn Free-tier budget. Prompt used: "Use your scheduled rent charges tool to generate the scheduled rent charges that are due for my leases now. Report exactly how many charges it created."
- **Build (verified first-hand, Fly Machines API):** machine 7815642c33e248, state started, image `GH_SHA` label `7610217be295e5a053fe08eb79ce09d2c68d9b7b` (7610217b), Fly release version 196 — the expected build; no round had landed.
- **Attempts:** two, spaced (the wholesale target and a pause ran between them). Both returned HTTP 429 before any tool call, so the rent-charge generation never ran through Pax in this lane.
- **toolCalls receipt summary:** attempt 1 and attempt 2 identical — `ackStatus 200`, chat `status 429`, `toolsCalled: []`, `generate_scheduled_rent_charges` found: false. Exact response body (both attempts): `{"error":"PLAN_LIMIT_REACHED","message":"You've used all 5 Pax messages included this month on Free. Starter allows 1,500 Pax messages a month.","statusCode":429,"details":{"resourceType":"ai_requests","currentTier":"free","currentCount":5,"currentLimit":5,"nextTier":"starter","nextTierLimit":1500,"nextTierMonthlyPriceCents":4900,"upgradeUrl":"/settings#billing?tier=starter","title":"Pax message limit reached on Free","nextTierName":"Starter"}}`
- **DB census before/after (rent_charges, org 146, read back both attempts):** BEFORE count 3, total 360,000¢ — AFTER count 3, total 360,000¢, unchanged in both attempts. This equality is recorded honestly as a consequence of the tool never executing (429 at the chat gate), **not** as an idempotency pass: the exercise's assertion (a Pax-driven rerun inserting 0) could not be tested. No charges were inserted by this lane; nothing was deleted or mutated.
- **Verdict: QUOTA-STILL-BOUND.** The quota is a monthly Free-tier cap (5/5 consumed by the walk's own turns earlier today), not a transient rate limit, so it does not clear on a same-day retry; `generate_scheduled_rent_charges` remains UNEXERCISED through Pax (its idempotency stands proven only by the walk's two direct deployed-cycle runs: run 1 inserted exactly 3 charges / 360,000¢, run 2 inserted 0). It becomes exercisable when org 146's monthly Pax allowance resets (or the org's tier changes) — no further retries were made (two-attempt cap honoured). No other org data was touched; zero mail, zero money. Raw outputs: `~/workspace/scratch/pax-ridealong-20261126/bh-output.txt` and `bh-output-attempt2.txt`.

---

## Dec-1 quota exercise — 2026-12-01 (seat 1 successor 833, per dec1-pax-exercise-pack-2026-11.md)

- **Target:** org 146 ("BHWALK-20261126 Rentals Co") — exercise `generate_scheduled_rent_charges` through Pax (POST /api/ai/chat), the seventh BH tool left unexercised by the Nov-26 quota.
- **Build (verified first-hand, three ground truths):** main `ea3d132caf12ee5cb048c392229fb0b6de23b03f` (unauthenticated api.github.com) · Fly release **v210**, web machine **7815642c33e248** state=started, image deployment-01M8Q8E2JMPWZ91208C9CB2SZF · /api/health 200 (known degraded shape), served entry chunk index-DGgBejFg.js. Differs from the Nov-26 build (7610217b/v196) — the desired outcome per pack §1.1.4.
- **Run:** one turn, fired 2026-12-01T05:00:35Z, immediately after Exercise A passed. Script: `~/workspace/scratch/pax-ridealong-20261126/bh-ridealong.mjs` unchanged, via the ws-walk `run.py` Fly-exec driver. Raw output: `~/workspace/scratch/pax-dec1-20261201/bh-output-dec1.txt`.
- **Pre-census (same-day, in-script; independently re-read at 04:42Z):** `rent_charges` org 146 = **n 3, total 360000¢** — the three November charges (A $1,500 due 11-26 · B $1,200 due 11-26 · C $900 due 11-01). The daily cycle had NOT added December charges on its own.
- **Receipt:** ackStatus **200** · chat **status 200** · model `anthropic/claude-haiku-4.5` · `toolsCalled: ["generate_scheduled_rent_charges"]` · tool **found=true, success=true**, result: throughDate "2026-12-01", **inserted 3, insertedTotalCents 360000, skippedDuplicate 0**, leasesConsidered 3, skippedPartialPeriods []. Pax's reported number (3 charges, $3,600) agrees with the tool result and with the DB delta exactly.
- **Census after:** **n 6, total 720000¢**. Row-level classification (every row read back): the 3 pre-existing November rows unchanged; **3 new rows, all month 2026-12-01** — lease C (a3cf5efd) **$900 due 2026-12-01** (id c8d9a3f6) · lease B (8aee6646) **$1,200 due 2026-12-26** (id 2a82d5a9) · lease A (a10f8476) **$1,500 due 2026-12-26** (id bb05a0e9).
- **§3.4 classification:** no duplicate (lease, charged_for_month) pair · every amount = the lease's exact rent · every due date = the lease's due day · tool-reported count (3) == DB delta (3) → **not a FAIL** on any of the pack's FAIL rules. **Verdict: PASS (scheduled generation), with one explained deviation from the pack's narrative expectation:** the pack expected only lease C's December charge on Dec 1 (reading A/B's December "periods" as starting on their Dec-26 due days). The tool instead generated the full December set: each new row's recorded period (`charged_for_month` = 2026-12-01) starts on or before the run date, satisfying §3.4 condition (d) on the row's own period field; the mechanism is that the tool generates the charge set for the month containing `through_date`, due-dated per each lease's due day — it does not gate generation on the due day arriving. No partial periods were invented (skippedPartialPeriods []), nothing was collected, no tenant was contacted (ledger entries only). Recorded as a semantics clarification for the coordinator, not a defect. (The Nov-30 $900 payment remains allocated to lease C's NOVEMBER charge e0d5cd13 — untouched by this run; the new December lease-C charge is a distinct, unpaid ledger row, as expected.)
- **Pax effect receipt:** the pack notes a successful call also writes a `recordPaxEffect` receipt server-side; no `pax_effect%` table exists in the staging schema (information_schema searched first-hand) and the artifact was not located under that naming — recorded as not-located; the toolCalls receipt + DB verification above are the pack's required proof and are complete.
- **No other mutation:** the run touched `rent_charges` only; no payments recorded by it, no mail, no money moved.
- **Verdict: PASS (scheduled generation, explained above).** Discharges the Buy-and-Hold (c) remainder and CR-080's quota remainder. **CR-080 stays HELD** on the §20 fold-in judgment (a coordinator act at the post-round fold-in) — this PASS supplies that judgment's missing input; it does not itself move the scorecard or release CR-080. The tool is no longer "unchanged because not executed": it executed, and what it did is recorded row-by-row above.
- **Turn budget:** 1 of December's 5 org-146 turns spent; 4 remain unspent.

---

# COMPLETION ADDENDUM — the org-146 staged payment legs, completed and censused

The transcription above ends with the org-146 Stripe payment legs STAGED.
They did not stay staged. Quoted from the fleet's claims-evidence record
(`hidden_files/seat8-coordinator-record-2026-12.md`, CR-079 section,
2026-12-01):

> The register entry's travelling residual ("the Stripe payment legs were
> NOT re-proven… STAGED as a separate browser act") is closed by: the
> **2026-11-30 completion** — org 146 onboarding submitted, account
> `acct_1Ufy22GzItRjTrC1` verified ENABLED (charges/payouts/
> detailsSubmitted true, requirements empty), three hosted sessions paid
> ($1,500 / $700 / $900) — and the **2026-12-01 independent censuses**:
> seat 832's pack pre-work and seat 1900's cross-check agree first-hand
> (org 146 = 3 charge rows / 360,000¢ for November; the Nov-30 $900
> payment `4276cea0` allocated to lease C's charge `e0d5cd13`, balance
> → 0; Stripe side exactly 3 charges / $3,100, the ledger's 4th row
> being the Pax-recorded $500 ACH).

With that completion, org 146's journey stands walked end-to-end on its
own fixtures: charge A $1,500 paid in full, charge B $1,200 settled across
the Pax-recorded $500 partial + the $700 hosted remainder, charge C $900
paid from posture `late` — $3,600 of ledger charges, $3,100 of it through
hosted Stripe sessions on the landlord's own connected account, $500
recorded through Pax from the landlord's own rails, and nothing through
the platform account at any point.

**Current-build re-proof of the rent loop (2026-12-03):** the repo's own
Stripe BH smoke suite (fixture + hosted-page driver + verify) ran on
merged main `9821aac1a11eeb2c2e32c2e4ed0ded88252357b0` as run
**47061744978** and passed in full — B1 full payment (120,000¢), B2
partial payment (50,000¢ posted with `isPartial`, charge balance exactly
70,000¢; the mint cross-check agreed with the lease-wide derived
outstanding of 240,000¢), B3 remainder (70,000¢) posted by the webhook
alone with no verify call, **VERIFY-ALL PASS** (org 154 fixture state;
fleet record `hidden_files/seat-postmerge-1007-record-2026-12.md`).

**What this record does not claim:** a strict single-run Legs-1–N
execution on one org/one build (see the header's honest-scope statement);
any bar other than (a); the rent-roll import first-value path (named NOT
walked in the transcription); or the W-01 onboarding-card rendering
(named UNVERIFIED in the transcription — a (d) item, not an (a) leg).
