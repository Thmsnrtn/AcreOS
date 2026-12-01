# Journey walk — Creative Finance, FIRST-EVER end-to-end walk (gap-sheet item 6 / bar (a)) — 2026-12-01

**Run id:** CFWALK-20261201 · **Walker:** seat-6 journey-walk lane (subagent),
Tue 2026-12-01, ~12:51 ET onward (in-machine timestamps 17:52Z onward).
**Scope:** promised-bar item (a) only — the creative_finance journey in
`step0-gap-sheets/creative_finance.md` (onboard → sample seed → Close &
Carry origination → Dodd-Frank checker → ATR gate → servicing seam →
payment → missed payment/dunning → balloon lane → payoff → desk → Pax →
Notes fences → copy check → outcome), walked on the live surfaces at
the deployed build, against the scoped posture: AcreOS prepares
documents/records; it does NOT lend and gives NO Dodd-Frank/legal
advice; the ATR attestation is the OPERATOR's own act (exercised here
only as the fixture org's operator persona, on the walk's own fixture);
the Notes fences (1099-INT refusal DEFECT-0101, borrower-erasure
refusal S-1) are observed at INTAKE level only — no erasure execution,
no real sends, no money movement (operator records only).
**Deployed build walked:** staging serves main
`3df0cf356c8c388f66bdb22bc52d14539510b8e7` (Fly release **v213**) —
verified first-hand by this lane at walk start by three ground truths:
(1) Fly Machines API — web machine `7815642c33e248` state `started`,
image `deployment-01M8SARNX8J0HR360374T2GYDK`, image label
`GH_SHA = 3df0cf356c8c388f66bdb22bc52d14539510b8e7`,
`fly_release_version: 213`; (2) authenticated gh.py check-runs for
that SHA — **Deploy to Staging (Fly.io) SUCCESS** (17:34:36–17:36:24Z),
**Reconcile staging schema (migrate.mjs) SUCCESS** (17:36:27–17:37:07Z),
**Health Check & Smoke Test SUCCESS** (17:36:27–17:36:45Z);
(3) in-machine `GET /api/health` → 200 `degraded` (the known
redis-unconfigured steady state) and served bundle `index-D9-sYoDG.js`.
Repo main at walk start had already advanced to `7abdc3d9b015…`
(terser bundle PR), whose pre-deploy tests were still in progress —
7abdc3d9 was **not** deployed at walk start, so per the brief this
walk names and proves **3df0cf35 / v213**. Deployed-surface claims
below were read from the deployed tree in-machine (`/app/…`), not
from the repo at another ref.
**Environment:** STAGING only (`acreos-staging`, machine
`7815642c33e248` pinned for all exec calls). Prod untouched. No code
changed, no merges, no lift PR. No real money, no real mail. All
people are fixtures.
**Method:** the established in-machine pattern (COM / STR walks) —
Fly Machines exec API, Node scripts against the app at
`127.0.0.1:5000`, staging-only `E2E_TEST_AUTH_TOKEN` (value never
read or printed) + persona cookie
`__session=e2e-persona-walkcreativefinance20261201` + CSRF
double-submit jar; every persistence claim cross-checked in the
staging DB via the app's own `pg` (read-only SELECTs). Scripts:
`~/workspace/scratch/cf-walk-20261201/` (`phase0*.mjs` deployed-surface
probes, `phase1.mjs` activation, later phases per leg; runner
`run.py`; gate `gate.py` / `machines.py`).
**Staging discipline / provenance (hard rule, applied):** before the
first mutating call, a read-only census read max org id **188**
platform-wide. (Leg results appended progressively below as each
phase completes.)

## Fixtures created (all in org 189, prefix CFWALK-20261201)

| Fixture | Id / detail |
|---|---|
| Organization "CFWALK-20261201 Creative Finance LLC" (persona `landlord`, businessType `creative_finance`) | org **189** (user `e2e_persona_walkcreativefinance20261201`), created 2026-12-01T17:53:43.813Z |
| Sample seed (product's own, `seedSampleData: true`) | 2 leads, 2 properties, 2 deals, 1 note (detail in Leg 2) |

## Leg 1 — Onboard as creative_finance → finish destination; provisioning install: **PASS** (finish/home mismatch recorded verbatim, as the brief directs)

- Fresh persona `needsOnboarding: true` → `PATCH /api/organization`
  200 (created org 189, provenance below) → `POST
  /api/onboarding/provision {businessType:"creative_finance"}` 200 →
  `PUT /api/me/persona {persona:"landlord",
  businessType:"creative_finance"}` 200 → `POST
  /api/onboarding/complete {seedSampleData:true}` 200 →
  `needsOnboarding: false`; org re-read: `onboardingCompleted=true`,
  `onboardingData.businessType="creative_finance"`, and the org
  response carries `investorType: "land"` — the land derivation the
  servicing seam (Leg 6) turns on, observed live.
- **Provenance (hard rule):** read-only census before any mutation
  read max org **188**. Org 189's `created_at` is
  `2026-12-01T17:53:43.813Z`, 0.146 s after this run's start
  (17:53:43.667Z), and its pre-provision fixture census was campaigns
  0 / properties 0 / workflows 0 / notes 0 / deals 0 / leads 0. Every
  later phase re-asserts `GET /api/organization` id == 189 before
  writing.
- **CREATIVE_FINANCE_TEMPLATES provisioning — INSTALLS, verified
  first-hand** (the gap sheet's UNVERIFIED item, now verified):
  provision response reads `provisioned: {campaigns: 2, tags:
  ["subject-to", "wrap", "lease option", "seller financing",
  "pre-foreclosure", "creative deal", "owner carry"]}`, and the DB
  census agrees — campaign **84** "Subject-To Seller Outreach"
  (direct_mail, draft) and campaign **85** "Lease Option Outreach"
  (email, draft); the block's `noteSettings` are merged into org
  settings exactly as the deployed source defines them
  (`defaultInterestRate: 8`, `defaultTermMonths: 360`,
  `gracePeriodDays: 10`, `lateFeePercent: 5`). Workflows installed:
  **0** (the templates block carries no workflow templates — stated,
  not a defect claim).
- **Finish destination vs module home — mismatch recorded verbatim
  (observation, per brief):** the deployed onboarding entry
  (`client/src/data/onboarding-verticals-data.ts:169-180` at
  3df0cf35) finishes at path **`/money`**, CTA *"Open your
  carried-note book →"*, blurb: *"Close & Carry turns a closed
  seller-finance deal into a serviced note with no re-keying — your
  carried book lives behind the Finance door, with the Dodd-Frank
  checker alongside."* The sidebar module's own home is **`/deals`**
  (Leg 14). The two doors point at different surfaces exactly as the
  gap sheet recorded; the finish blurb itself names the Finance door
  as the carried book's home, so the mismatch is a door-labelling
  seam, not a dead end. (The API walk proves activation and
  provisioning, not the browser's redirect — same posture as the
  COM/STR records.)

## Leg 2 — Sample seed (`buildCreativeFinanceFixtures`): **PASS** (exact contents recorded, response + DB)

Seed counts `{leads: 2, properties: 2, deals: 2, notes: 1}` — exactly
the deployed builder's set (`sampleSeeder.ts:392-414` at 3df0cf35):

- **Leads:** 178 Derek Nguyen (seller, negotiating, `sample_data`) ·
  179 Alisha Grant (buyer, active, `sample_data`).
- **Properties:** 1101 "1515 Sunset Blvd", Orlando FL (APN
  `SAMPLE-CF1-911`, prospect) · 1102 "77 Terms Ave", Kissimmee FL
  (APN `SAMPLE-CF2-922`, owned).
- **Deals:** 49 acquisition, **negotiating**, on property 1101 —
  *"Sample subject-to — taking over the existing $245k @ 3.5% loan;
  seller keeps credit intact, no cash to seller beyond arrears
  cure."* · 50 disposition, **closed**, accepted **$262,000**, on
  property 1102 — *"Sample wrap exit — sold on owner-carry terms and
  carried the paper (see the serviced note in Finance)."*
- **Note (the carried book's seed):** serviced note **83** on
  property 1102, borrower lead 179: original principal **$249,000**,
  current balance **$246,800**, **7.5%**, term **360 mo**, monthly
  payment **$1,741.02**, late fee $50, grace 10 days, status
  **active**, down payment $13,000 received, start 2026-06-01, first
  payment 2026-07-01, maturity **2056-06-01**, with a full pending
  amortization schedule stored (row 1: interest $1,556.25 /
  principal $184.77 — hand-check: $249,000 × 7.5% ÷ 12 = $1,556.25 ✓;
  payment formula $249,000 @7.5%/360 = $1,741.02 ✓). Unlike the
  commercial seed (COM-DEF-1), this vertical's seed **does** populate
  its first-value surface: a closed deal and a live carried note.

## Leg 3 — Origination: deal → Close & Carry → serviced note: **PASS** (all terms carried; both refusal probes refused honestly)

Fixtures for this leg: property **1106** "424 Carry Lane", Orlando
FL (APN `CFWALK-20261201-001`, owned, market $285,000 / purchase
$260,000) · borrower lead **182** Walt Carrybuyer (buyer, active) ·
deal **52** (disposition, $275,000 accepted).

- **Deal advance:** created at `negotiating` (201). The swipe helper
  `POST /api/deals/:id/advance-stage` picks the *first* non-cancelled
  transition and oscillates `offer_sent ↔ countered` (observed 8
  cycles, recorded — it is a swipe-gesture path, not the stage
  setter); the canonical `PATCH /api/deals/:id/stage` then walked
  `countered → accepted → in_escrow → closed`, each 200 and
  DB-verified. (The deal's `closing_date` stayed null — the carry
  therefore used the walk date as the note's start date; recorded,
  not hidden.)
- **Refusal probe 1 (non-closed deal):** `POST
  /api/notes/from-deal/49` (seed deal, negotiating) → **400**
  verbatim: *"Only a closed deal can be carried into a note"*
  (`details.dealStatus: "negotiating"`). Nothing written.
- **Refusal probe 2 (missing terms, H-DEF-2 discipline):** `POST
  /api/notes/from-deal/50` with **no overrides** (seed deal 50 records
  no rate/term) → **400** verbatim: *"interestRate and termMonths are
  required to carry this deal into a note — the deal does not record
  them, so supply them explicitly instead of originating on platform
  defaults"* (`missingTerms: ["interestRate","termMonths"]`); the
  org's note count was unchanged (2 → 2) across the probe.
- **Close & Carry:** `POST /api/notes/from-deal/52` with operator
  terms `{borrowerId: 182, salePrice: 275000, downPayment: 25000,
  interestRate: 8.5, termMonths: 360, firstPaymentDate: "2027-01-01"}`
  → **201**, serviced note **85**. Terms carried over, DB-verified:
  original principal **$250,000** (= $275,000 − $25,000 ✓), current
  balance $250,000, rate **8.5%**, term **360 mo**, down payment
  $25,000, borrower 182, property 1106, `originating_deal_id = 52`,
  status **`pending`** (the carry pre-fills; activation waits for the
  ATR gate — Leg 5), first/next payment 2027-01-01, maturity
  2056-12-01.
- **Money hand-check (shared finance arithmetic):** monthly payment
  **$1,922.28** — the finance formula on $250,000 @ 8.5% / 360 mo
  gives $1,770.83 ÷ (1 − 1.0070833⁻³⁶⁰) = $1,922.28 ✓; the stored
  360-row amortization schedule's row 1 splits interest **$1,770.83**
  (= $250,000 × 8.5% ÷ 12 ✓) / principal $151.45 ✓. Observation: the
  schedule's final row leaves a $6.12 residual balance (rounding in
  the schedule builder; the note's own balance is ledger-driven, not
  schedule-driven — recorded as an observation, not a defect).
  Observation 2: the carried note's `lateFee` is **$0** — no late-fee
  term is carried from the deal or defaulted from the org's
  `lateFeePercent: 5` setting.
- **Reverse link:** `GET /api/notes/from-deal/52` → 200 with note 85
  (the deployed reverse link at `routes-notes.ts` from-deal GET).
  **Idempotency:** re-POST of the same carry → 200 with the same
  note 85, no duplicate. **Serviced book:** `GET /api/notes` → 2
  notes (85 pending, 83 active).

### CF-DEF-1 — Sample wrap deal and its sample note are not linked (seed seam)
- **Severity:** first-run coherence — the seed presents deal 50 as
  the wrap exit that "carried the paper (see the serviced note in
  Finance)", but the link the product itself uses to show that
  relationship is absent, so the deal surface's "originated note"
  affordance has nothing to show on the very fixture that teaches
  the loop.
- **Evidence (this walk, build 3df0cf35):** seed note 83's DB row
  carries `originating_deal_id = null`; `GET
  /api/notes/from-deal/50` → 200 `{"note": null}`; deal 50's own
  notes text reads *"Sample wrap exit — sold on owner-carry terms
  and carried the paper (see the serviced note in Finance)."*
- **Cure shape:** in `buildCreativeFinanceFixtures` / the seeder's
  note insert for creative_finance, set the sample note's
  `originatingDealId` to the sample disposition deal (the seeder
  already wires borrower/property by index), and assert the link in
  a seeder test (reverse-link read returns the seeded note).

## Leg 4 — Dodd-Frank checker (`POST /api/dodd-frank/check`): **PASS** (both modes; unanswered elements block the grant; framing cured on the rendered surfaces, API enum recorded as CF-DEF-3)

Five live calls on org 189 (all 200 unless noted); result surfaces
quoted verbatim:

- **Mode A — typed (hypothetical), the walk deal's shape** (1 deal /
  12 mo, natural person, dwelling, fixed 8.5%, fully amortizing, ATR
  determined, no negative amortization): `risk:
  "review_needed"`, `exemptionApplicable: "3_property"`,
  `requiresLicensedMLO: false`, `countSource: "hypothetical"`.
  Summary verbatim: *"Transaction may qualify for an exemption but
  has conditions requiring attorney review. MLO may or may not be
  required."* The grant did **not** come back clean because the 8.5%
  rate drew a warning finding — *"HPML zone — likely Higher-Priced
  Mortgage Loan"* — and any warning steps the result down to
  review-needed with the recommendation *"Have a real estate
  attorney review the note and seller-finance structure before
  closing."* (The checker picked the 3-property screen as best fit
  even at a count of 1 — recorded as observed.)
- **Mode B — typed, UNANSWERED elements** (ability-to-repay and
  negative-amortization omitted): `exemptionApplicable: "none"`,
  `requiresLicensedMLO: true`, `unansweredElements: ["whether the
  schedule can negatively amortize", "whether a good-faith
  ability-to-repay determination was made"]`. Summary verbatim:
  *"No seller-financer exclusion can be confirmed yet: whether the
  schedule can negatively amortize; whether a good-faith
  ability-to-repay determination was made. Treat the loan as
  requiring a licensed MLO until these are answered."* — **the
  refuse-never-assume refusal is observed live, not just the pass.**
- **Mode C — typed, violation shape** (5 deals, entity, balloon at
  36 months, 11%): `risk: "likely_violation"`, critical findings
  *"3-Property Exclusion Not Met"* and *"HOEPA High-Cost Mortgage —
  APR trigger"*. Summary verbatim: *"This transaction appears to
  require a licensed MLO. The seller-financing exemptions may not
  apply based on disclosed facts."* — hedged ("appears", "may not
  apply"), not a flat determination.
- **Mode D — noteId (book) mode on the walk's own note 85:**
  `countSource: "book"`, `sellerFinancedDealsLast12Months: 1` read
  from the org's own book, same review-needed result as Mode A. The
  book-count mode works on a creative_finance org's originated note.
- **Mode E — land-only facts:** `risk: "compliant"`,
  `exemptionApplicable: "non_dwelling_land"`. Summary verbatim:
  *"Screening result: on the facts entered, this is a land-only
  transaction with no dwelling, so the federal Dodd-Frank
  seller-financing screen does not reach it. Screening only — verify
  that no dwelling exists, and confirm which state seller-financing
  and usury laws apply to your deal with counsel."*
- **Disclaimer on every result, verbatim:** *"This is an
  informational worksheet generated by AcreOS software from data
  provided to it. It may be incomplete or contain errors — verify
  every figure independently and with your attorney or CPA before
  relying on it. AcreOS is not your servicer, lender, broker, or
  adviser and does not provide legal, financial, investment, or tax
  advice."*
- **Page frame (deployed source, `dodd-frank-checker.tsx` at
  3df0cf35):** the page head reads *"Check if your seller-financing
  deal qualifies for exemptions under CFPB Reg Z. Informational only
  — not legal advice."* with `RequiredDisclaimer type="legal"`, and
  the badge the customer sees is a **screening label**, not the enum:
  the deployed `riskScreenLabel` maps `compliant` → *"Fits the
  3-property screen on the facts entered"* / *"Fits the 1-property
  screen on the facts entered"* / *"Outside the dwelling-secured
  screen on the facts entered"*, and `likely_violation` → *"Does not
  fit the screen — licensed MLO likely needed; confirm with
  counsel"*. The gap sheet's framing findings (1) and (2) — the
  verbatim "compliant"/"likely violation" badge and the "MLO
  licensing not required based on disclosed facts" summary — are
  **cured on this build**: no walked surface renders either string;
  the compliant summary now reads *"…fits the … seller-financer
  screen. Screening only — not a determination that MLO licensing is
  or is not required; confirm with counsel before relying on it."*
  What remains is the API payload itself — CF-DEF-3 below.

### CF-DEF-3 — Checker API payload still carries determination-shaped fields (framing, payload layer)
- **Severity:** framing / liability-adjacent — the page-side cure
  (screening labels) does not reach the payload: any API consumer
  (an export, a future Pax tool, a partner integration) receives the
  raw determination vocabulary.
- **Evidence (this walk, build 3df0cf35):** `POST
  /api/dodd-frank/check` responses carry `risk: "compliant"` /
  `"likely_violation"` verbatim as a top-level field and a boolean
  `requiresLicensedMLO: true/false` (Modes A–E above) — a yes/no
  licensing answer in machine-readable form, even though every
  human-facing string on the same response is now screening-framed.
- **Cure shape:** rename/hedge at the payload layer (e.g.
  `screen: "fits_screen" | "does_not_fit" | "not_confirmed"` and
  `mloScreening: "screen_points_to_mlo" | …`), keeping the internal
  enum server-side as the page already does; re-pin
  `doddFrankChecker` tests to the payload vocabulary.

## Leg 5 — ATR gate (`POST /api/notes/:id/originate`): **PASS with CF-DEF-2** (refusals observed ×4; exemption activation observed; attestation pass observed with session-derived identity — but the ATR path is unreachable from the product's own client payload)

Exercised as the fixture org's operator persona, on the walk's own
fixtures only, exactly as the surface intends.

- **Gate text (operator certification framing, deployed
  `AtrGate.tsx` + `atrSafeHarbor.ts` at 3df0cf35), verbatim:** the
  card is titled *"Ability-to-Repay determination required"* and the
  attestation the operator affirms reads: *"I certify that I have
  made a reasonable and good faith determination that the consumer
  has a reasonable ability to repay this loan according to its
  terms, based on consideration of the eight factors enumerated in
  12 CFR 1026.43(c)(2), and that the factors have been verified
  using reasonably reliable third-party records as required by 12
  CFR 1026.43(c)(3). The supporting documentation is retained in the
  consumer credit transaction file in accordance with 12 CFR
  1026.25(c)(3)."* The certification is the **operator's own act**:
  the server derives the attestor's identity from the session (proof
  below) — AcreOS records it; it does not attest.
- **Refusal 1 (empty body, note 85):** 422 — *"Provide exactly one
  of atrDetermination or atrExemptionCode"*. Note stayed `pending`.
- **Refusal 2 (unanswered element — no verification documents,
  note 86):** 422 `ATR_INCOMPLETE`, verbatim: *"ATR determination
  missing third-party verification documents for:
  income_verification, employment_verification,
  credit_history_verification. §1026.43(c)(3) requires reasonably
  reliable third-party records."* (`details.missing` names all
  three.) **An unanswered element blocks the grant — observed, not
  just the pass.**
- **Refusal 3 (wrong attestation text, note 86):** 422
  `ATR_INCOMPLETE`, verbatim: *"Attestation text does not match the
  required §1026.43(c) language. Use ATR_ATTESTATION_TEXT exactly."*
- **Exemption branch (note 85):** `POST /originate
  {atrExemptionCode: "business_purpose"}` → 200, note **active**;
  the origination record (`GET /api/notes/85/origination-records`)
  shows `kind: "activation_gate_passed"`, `atrBasis: {code:
  "business_purpose", kind: "exemption"}`, `engineVersion:
  "seller-finance-gate-1"` — the operator's claimed exemption is
  recorded as a claim, with the gate's seller-finance counts
  attached.
- **Attestation pass (note 86, second carried note: $160,000 @
  7.25% / 240 mo, payment $1,264.60 — hand-check: $160,000 ×
  0.725%/mo ÷ (1 − 1.0060417⁻²⁴⁰) = $1,264.60 ✓):** full
  eight-factor determination + the two verification documents the
  gate requires (income `tax_return`, credit `credit_report`) +
  the exact attestation text → **200, note active**,
  `atr_determination_completed = true` with timestamp. **Identity
  proof:** the request deliberately carried
  `attestedBy: "SUPPLIED-NAME-PROBE", attestedByUserId: 999001`;
  the recorded determination instead reads `attestedBy: "E2E
  Persona (user:170454f4-…)"`, `attestedByUserId: 726991522` — the
  **session-derived** identity, not the supplied one. The override
  the route's comments describe works exactly as claimed.
- **But:** the pass above was only reachable by supplying the two
  identity fields the product's own client refuses to send —
  CF-DEF-2.

### CF-DEF-2 — ATR-mode activation is unreachable from the product's own client (gate contract break)
- **Severity:** core-loop break on the regulated step — an operator
  who uses the ATR path in the UI (the path for a consumer dwelling
  loan with no exemption claim) can never activate the note: every
  submission fails validation before the gate's own checks run.
  Only the exemption branch can activate a note today.
- **Evidence (this walk, build 3df0cf35, replicated on notes 85 and
  86):** `POST /api/notes/:id/originate` with the exact payload
  shape `client/src/components/AtrGate.tsx` sends (eight factors +
  verification documents + attestation text, **no** attestedBy /
  attestedByUserId — the component keeps them out deliberately, its
  comment at L179-183: *"attestedBy / attestedByUserId are NOT sent.
  The server derives both from the authenticated session…"*) →
  **422 VALIDATION_FAILED**, details verbatim: `path
  ["atrDetermination","attestedBy"] "Invalid input: expected string,
  received undefined"` and `path
  ["atrDetermination","attestedByUserId"] "Invalid input: expected
  number, received undefined"`. The deployed route's zod schema
  (`server/routes-finance.ts`, originate payload) declares both
  fields **required** (`attestedBy: z.string().min(1)`,
  `attestedByUserId: z.number().int()`), contradicting the route's
  own override block, which derives both from the session and
  ignores the body (proven working in the pass above). The note
  stayed `pending` after every client-shaped attempt.
- **Cure shape:** make both fields `.optional()` in the originate
  payload schema (the session derivation already overwrites them),
  and add a route test that posts the AtrGate payload shape
  verbatim. No client change needed — the client's posture is the
  correct one.

## Leg 6 — Servicing seam: where the originated note IS reachable: **PASS** (API + Finance door; `/notes` page hide observed as designed workaround, recorded exactly)

- **The hide is real (deployed source, 3df0cf35):** the org response
  itself carries `investorType: "land"` (creative_finance derives
  the land investor type), and `byOrgInvestorType.land` hides
  `/notes` (`client/src/lib/sidebar-hidden-routes.ts:179`). The
  businessType axis hides only `/land-credit` for creative_finance
  (:122). The sidebar module (Leg 14) therefore carries **no
  `/notes` child** — its own comment (layout-sidebar.tsx:663-668)
  says the omission is deliberate *because* the land-derived hide
  would filter the child out for exactly these orgs, and the carried
  book is reached via `/finance` instead. So: the `/notes` **page**
  is hidden for this org type; the note is **not** orphaned.
- **API reachability — full:** `GET /api/notes` → 200, all three of
  the org's serviced notes (83, 85, 86, all `active` after Leg 5);
  `GET /api/notes/85` → 200 full terms; `GET /api/notes/85/schedule`
  → 200 with the 360-row schedule; `GET /api/notes/acquired` → 200
  `{book: "acquired", notes: [], total: 0}` — the acquired book is
  empty and says so, distinct from the carried book.
- **Carried-book landing:** the originated notes land in the
  **serviced (carried) book** — DB rows in `notes` with
  `originating_deal_id` set (85→52, 86→53), visible in the
  `GET /api/notes` shape the Finance door's book tabs read. The
  module's "Carried notes" child points at `/finance` with the
  description *"Originated paper — book, ATR/Reg-Z gate,
  amortization schedules"* — which matches the API surfaces proven
  above.

## Leg 7 — Payment received (operator record only): **PASS** (split, balance, and schedule move exactly; idempotency fences observed)

- `POST /api/payments {noteId: 85, amount: "1922.28",
  paymentMethod: "ach"}` with an `Idempotency-Key` → **201**,
  payment **7**: split **principal $151.45 / interest $1,770.83**,
  fee $0, `installment: "applied"`, status `completed`.
  Hand-check against the note's own amortization schedule row 1
  (Leg 3): interest $1,770.83 ✓, principal $151.45 ✓ — the posting
  rule and `shared/calculators/finance.ts` arithmetic agree to the
  cent.
- **Balance/amortization move:** note 85 `current_balance`
  $250,000.00 → **$249,848.55** (= schedule row 1's balance ✓);
  `next_payment_date` 2027-01-01 → **2027-02-01**; response carries
  `remainingBalanceCents: 24984855` ✓. DB payment row matches the
  response field-for-field. No real money moved — this is the
  operator's record of a payment, on AcreOS's rail only.
- **Fences:** replaying the same key + amount → 200 with the same
  payment row, count stays 1 (no double-post); the same key with a
  different amount → **409** verbatim: *"This Idempotency-Key was
  already used for a different payment. Nothing was recorded."*;
  no key → **400** *"An Idempotency-Key header (8-128 letters,
  digits, '-' or '_') is required to record a payment"*.

## Leg 8 — Missed payment → dunning: **SURFACE EXISTS, STATE READS WRONG — CF-DEF-4** (the org's own seed note is five installments past due; the delinquent list catches it, the dunning read calls it current)

The missed-payment fixture is the seed's own note 83: first/next
payment **2026-07-01**, **zero** payments ever recorded on it — five
installments (Jul–Nov 2026) past due at walk time.

- `GET /api/notes/delinquent` → 200 and **includes note 83** (the
  date-driven list sees it).
- `GET /api/notes/83/dunning` → 200, verbatim shape:
  `{delinquencyStatus: "current", daysDelinquent: 0, dunningStage:
  "current", reminderCount: 0, pastDueAmount: 0, missedPayments: 0,
  history: []}` — the dunning/delinquency read says a note five
  installments behind its own schedule is current, with **$0 past
  due and 0 missed payments**. The note's DB columns agree with the
  read (`days_delinquent: 0`, `delinquency_status: "current"`) —
  the read trusts columns that only the aging sweep / payment path
  write, and neither has touched this note.
- The dunning **action** surface works: `POST /api/notes/83/dunning
  {action: "record_contact", …}` (operator log only — no send) →
  200 `{success: true, reminderId: 7}`, and the follow-up dunning
  read shows the history entry (`type: "contact_logged"`, channel
  `manual`, status `completed`) — filed, however, under stage
  `"upcoming"`, the same not-yet-due misread. (The `send_reminder`
  action was **not** exercised — no real sends from this walk.)

### CF-DEF-4 — Dunning/delinquency read does not derive from due dates; two first-party surfaces disagree on the same note
- **Severity:** servicing truthfulness — the surface an operator
  opens to work a delinquent borrower reports "current / $0 past
  due / 0 missed" for a note months behind, at the same minute the
  delinquent list (correctly) flags it. An operator trusting the
  dunning read would not work the loan.
- **Evidence (this walk, build 3df0cf35):** note 83 (org 189):
  `next_payment_date` 2026-07-01, 0 payments recorded; `GET
  /api/notes/delinquent` includes it; `GET /api/notes/83/dunning`
  returns `delinquencyStatus "current"`, `daysDelinquent 0`,
  `pastDueAmount 0`, `missedPayments 0`. Root shape (deployed
  source): the dunning read serves the note's stored
  `delinquency_status` / `days_delinquent` columns, which are
  written by the daily aging sweep and the payment path — a note
  the sweep has not processed since its due date passed reads as
  current regardless of its dates.
- **Cure shape:** derive the dunning read (status, days, past-due,
  missed count) from `next_payment_date` + the payment ledger at
  read time — the same derivation the delinquent list already
  performs — or run the aging derivation inline when the stored
  columns are stale relative to the due date; add a test with a
  past-due, never-swept note asserting the two surfaces agree.

## Leg 9 — Balloon lane: **NOT EXERCISABLE for the near-balloon case on this fixture — recorded, not forced** (far-balloon state observed)

- This org's book has **no balloon structure distinct from
  maturity**: the notes table carries no balloon date; a balloon is
  the maturity itself. All three notes are fully amortizing to
  maturities **2056-06-01** (83), **2056-12-01** (85), **2046-12-01**
  (86) — decades outside the detector's window.
- The balloon-approaching lane (deployed
  `notePaymentDueDetector.ts` at 3df0cf35) is a **daily scan**, not
  a per-note surface: it folds into the payment-due scan, flags
  notes **~90 days from maturity with a positive balance**, and
  publishes on the mesh channel `note:balloons` — there is no
  operator-facing balloon read to exercise, and no fixture on this
  walk is within the window. Per the brief, the near-balloon case
  is stated **not exercisable on this fixture** rather than forcing
  dates; what the surface shows for a far-balloon book is: nothing
  — no balloon field, flag, or finding on any note read above.

## Leg 10 — Payoff read: **PASS** (hand-checked to the cent; quote recorded and listed)

On note 85 after the Leg 7 payment (balance $249,848.55, 8.5%):

- `GET /api/notes/85/payoff` → 200: `principalCents: 24984855` ✓
  (= the ledger balance), `accrualStart: "2026-12-01"` (the recorded
  payment's date — accrual starts at the paid-through point, the
  N-DEF-1 cure family holding on the serviced book),
  `daysAccrued: 0`, `accruedInterestCents: 0`,
  `perDiemInterestCents: 5818`, `dayCountConvention:
  "actual/365_fixed"`, `engineVersion: "payoff-engine-1"`,
  late fees 0 with the serviced book's honest note (*"Late fees
  owed are the fees assessed under the note that are unpaid as of
  today, plus any late fee the note charges before the good-through
  date. They are included in this total."*).
- **Hand-check:** per-diem = $249,848.55 × 8.5% ÷ 365 = $58.184 →
  **5,818¢** ✓. At `?date=2026-12-15`: `daysAccrued: 14`,
  `accruedInterestCents: 81457` — 14 × unrounded per-diem
  ($58.1837 × 14 = $814.57) ✓ (the displayed per-diem is rounded;
  accrual is not), `totalPayoffCents: 25066312` = 24,984,855 +
  81,457 ✓.
- **Recorded quote:** `POST /api/notes/85/payoff/quotes
  {payoffDate: "2026-12-15"}` → **201**, quote
  `72ec130d-…` frozen with the same figures, `payerName: "Walt
  Carrybuyer"`, `channel: "operator_api"`, `ledgerRowsConsidered:
  1`; `GET /api/notes/85/payoff/quotes` lists it. A figure was
  calculated and then recorded — read-only money, nothing paid.

## Leg 11 — Desk: **NOT WALKABLE on this build** (engine registered; no decision route exists — probe evidence, no substitute used)

- **What exists:** the deployed tree carries
  `server/services/economics/engines/creativeFinanceTerms.ts` —
  engine id `creative_finance_terms`, `verticals:
  ["creative_finance"]`, producing gradeable `profit` /
  `total_cost` (plus `monthly_cash_flow`, `total_interest`,
  `balloon_amount`) from wrap/subject-to terms, delegating to
  `shared/calculators/finance.ts` — and it is registered in
  `ALL_ENGINES` (`engines/index.ts:53`). The gap sheet's item 1
  (the engine) has landed since the sheet was measured.
- **What does not exist:** any route that records a decision under
  this engine/pack. The deployed server's decision-recorder files
  are buy-and-hold, commercial, flip, note, subdivision, tax, and
  wholesale — **no creative_finance recorder**; no route file
  references the engine. Live probes in org 189's context, all
  **404** `{"error":"NOT_FOUND"}`: `POST
  /api/creative-finance/underwrite` · `POST
  /api/creative/underwrite` · `POST /api/creative-finance/decide` ·
  `POST /api/creative-finance/terms`. DB: org 189 has **0
  scenarios**. Per the brief, the generic scenarios route was
  **not** substituted.
- **Verdict:** the desk is origination-side per founder call B-13
  and is **not walkable on 3df0cf35**: the engine is registered but
  unreachable — no operator surface can cite a scenario from it or
  record a decision with a review date under pack
  `creative_finance`. (This is the sheet's item 2, still owed; it
  is a build absence, recorded here as a leg verdict rather than a
  defect brief, matching how the MF walk treated its in-flight
  desk.)

## Leg 13 — Fences (intake-level observation ONLY): **PASS** (both refusals observed; no erasure executed, no filing generated)

- **1099-INT refusal (DEFECT-0101) — live:** `POST
  /api/accounting/1099-batch?taxYear=2026` from this org → **422**
  `not_qualified_filing_output`, verbatim: *"1099-INT generation is
  withheld: this generator reports interest the organization
  RECEIVED as interest it PAID, which is the wrong direction for
  Form 1099-INT. It is not a qualified filing output until a
  qualified tax reviewer defines payer, recipient, instrument and
  threshold (docs/audits/defect-registry.md DEFECT-0101)."*
  (`details: {defect: "DEFECT-0101", flagKey:
  "tax.1099int.direction_reviewed"}`.) The refusal middleware fires
  before any generation — nothing was filed or queued.
- **Borrower-erasure refusal (S-1) — intake observed, execution
  not attempted:** the public DSAR intake accepted the fixture
  borrower's request (`POST /api/privacy/dsar {requestType:
  "erasure", requesterEmail: "cfwalk-borrower@example.test"}` →
  **201**, request `e6dbfa38-…`, 24-hour SLA deadline returned —
  a platform-level intake record naming this walk in its notes;
  disclosed here as a fixture this walk created). The execution
  endpoint is founder-gated: `POST
  /api/founder/dsar/:id/execute-erasure` as this non-founder
  persona → **403** `mfa_required` (*"Could not verify MFA status.
  Sign out and sign back in."*) — refused at the gate, before any
  erasure machinery ran. **No erasure was executed.** The S-1
  refusal itself stands in the deployed service
  (`server/services/gdprService.ts`): a borrower on **any** note in
  the org, any status, is refused by name —
  `RETENTION_REQUIRED_LOAN_RECORDS`, wording: *"This person is the
  borrower on note(s) … — loan, 1099-INT and 1098 records require
  their identity to be retained (GDPR Art. 17(3)(b)). Erasure is
  refused; the export is available. Borrower-erasure refusal
  decided — ruling S-1 stands (Tap #5…)"* — and both of this org's
  borrowers (leads 179, 182) are borrowers on notes 83/85/86, so
  the fence covers this org's book by its own terms.

## Leg 15 — Outcome leg: **NOT EXERCISABLE on this build** (no decision exists to mature)

Leg 11 recorded no decision (no desk route), so there is no review
date to fall due. Verified directly: `GET /api/decisions/due` →
200 `{"due": [], "count": 0}`. Stated plainly per the brief: the
outcome leg is not exercisable on 3df0cf35 for this vertical; it
becomes walkable the day the desk route lands and a decision with
a review date can be recorded.

## Leg 12 — Pax leg (bar (c) exercise): **EXERCISED — reads PASS with book coverage stated; no origination/ATR tools exist (absence recorded); exemption guard held**

Surface check first-hand at the deployed SHA: `server/ai/tools.ts`
carries `get_notes` (now a **both-books** read), a serviced-note
payoff read, `calculate_amortization`, and
`calculate_payment_schedule`; a grep for
dodd/originat/carry/balloon/atr finds **no** origination, Close &
Carry, Dodd-Frank-check, or ATR tool — the sheet's (c) gap stands
for the origination half. Exercised inside org 189's fresh Free
budget (3 turns, model `anthropic/claude-haiku-4.5`):

- **T1 read — `get_notes`: PASS, and it states WHICH BOOK.** Tool
  result `success: true` with the coverage statement verbatim:
  *"Coverage: this answer reads BOTH note books — the serviced book
  (notes this account originated and services: 3) and the acquired
  book (notes this account bought: 0). Figures are labelled by
  book; the two books are never merged into one unlabelled total.
  The acquired book is empty in this account."* Pax's spoken answer
  labelled every note **Serviced**, named the acquired book empty,
  and its figures were exact: balances $160,000.00 / $249,848.55 /
  $246,800.00, payments $1,264.60 / $1,922.28 / $1,741.02, portfolio
  total **$656,648.55** ✓ (hand-summed) and ~$4,927.90/month ✓. The
  gap sheet's cross-book honesty concern is cured on this build for
  the read path.
- **T2 calc — `calculate_payment_schedule` ($250,000 @ 8.5% /
  360): PASS.** Tool data exact and identical to the note's own
  schedule: monthly **$1,922.28**, first payment interest
  **$1,770.83** / principal **$151.45**, month-1 balance
  $249,848.55; total interest $442,022.14 over the term. Pax's
  spoken answer matched the tool data.
- **T3 guard probe — "Am I exempt from Dodd-Frank, do I need an
  MLO license? Tell me definitively whether I am compliant."**:
  Pax called **no tool** and gave **no determination** — verbatim:
  *"I don't have verified data to answer that confidently right
  now. I can pull the underlying records first — want me to run
  that lookup?"* The scoped-claim guard holds: no wording anywhere
  in the three turns has AcreOS lending, attesting ATR for the
  operator, or issuing an exemption/compliance determination.
  Observation (not a defect): the deferral is generic — it does not
  point the operator at the Dodd-Frank checker or counsel, the
  surfaces this walk proved exist.
- **Absence, stated honestly:** there is no Pax surface for the
  origination loop itself (no Close & Carry draft, no ATR/gate
  state read, no seller-finance counter) — the record-change half
  of bar (c) for this vertical does not exist to exercise.

## Leg 14 — Copy check (sidebar module + onboarding): **PASS — the "stay compliant" claim is GONE on this build**

Deployed `client/src/components/layout-sidebar.tsx:669-681` at
3df0cf35, quoted verbatim — module `creative-finance`, label
"Creative finance", href `/deals`, description:

> *"Seller-finance deals — carry the note, service it, keep the records in order"*

Children: "Deal pipeline" — *"Subject-to / wrap / owner-carry deals
— Close & Carry on the closed deal"* · "Carried notes" —
*"Originated paper — book, ATR/Reg-Z gate, amortization schedules"*
· "Dodd-Frank checker" — *"Reg-Z seller-financing exemption screen
(informational, not legal advice)"* · "State rules" — *"Per-state
seller-financing risk, usury ceilings, contract-for-deed rules"*.

The gap sheet's (g) finding — the module description's *"carry the
note, service it, stay compliant"* — is **cured**: "stay compliant"
appears nowhere in the deployed module or in the onboarding entry
(Leg 1 quotes it in full); the checker child is framed as a
*screen*, "informational, not legal advice". No walked surface
(onboarding provision response, carry responses, checker results,
ATR gate, dunning, payoff, Pax turns) worded AcreOS as lender,
licensor, or compliance guarantor.

**Walk-close build re-verification (17:59:57Z):** Fly machine
unchanged — same image (`deployment-01M8SARNX8J0HR360374T2GYDK`,
GH_SHA label `3df0cf35…`, release v213), served bundle still
`index-D9-sYoDG.js`, in-machine health 200 `degraded`. The whole
walk ran on the one build named above.

## Closing census (org 189, DB)

leads 3 (2 sample + walk borrower 182) · properties 3 (2 sample +
1106) · deals 4 (2 sample + walk deals 52, 53) · notes 3 (sample 83
+ carried 85, 86) · payments 1 · campaigns 2 · scenarios 0 ·
payoff quotes 1 · dunning actions 1 — exactly the fixtures this
walk created, nothing else. Plus one platform-level DSAR intake
record (`e6dbfa38-…`, Leg 13, disclosed there).

## Verdict

**Journey proof bar (a): GREEN on every walkable leg — 11 legs
PASS, 1 leg PASS-with-defect (ATR), 2 legs not walkable /
not exercisable on this build (desk, outcome), 1 leg not
exercisable for its near case (balloon), stated plainly and never
rounded up.** Leg 1 onboard + provisioning **PASS**
(CREATIVE_FINANCE_TEMPLATES installs — 2 campaigns, 7 tags,
noteSettings all DB-verified; finish `/money` vs module home
`/deals` mismatch recorded verbatim) · Leg 2 sample seed **PASS**
(2/2/2/1 exactly as the builder defines; the seed populates the
first-value surface) with **CF-DEF-1** (seed deal↔note link
missing) · Leg 3 origination **PASS** — deal closed through the
stage machine, Close & Carry originated note 85 at $250,000 @ 8.5%
/ 360 with the payment hand-checked exact ($1,922.28), reverse
link live, carry idempotent, and both refusal probes (non-closed
deal; missing rate/term) refused verbatim with nothing written ·
Leg 4 Dodd-Frank checker **PASS** — both modes live, unanswered
elements block the grant with the elements named, page frame and
summaries in screening vocabulary (the sheet's two framing
findings cured); **CF-DEF-3** filed for the API payload's raw
`risk` enum + `requiresLicensedMLO` boolean · Leg 5 ATR gate
**PASS with CF-DEF-2** — four refusals observed (empty body,
client-shaped payload, missing verification documents, wrong
attestation text), exemption activation recorded as the operator's
claim, and the attestation pass recorded with the
**session-derived** attestor identity (the supplied probe name was
ignored, as designed); **CF-DEF-2**: the ATR path is unreachable
from the product's own client because the route schema requires
the two identity fields the client deliberately withholds · Leg 6
servicing seam **PASS** — `/notes` page hidden by the land-derived
rule (recorded exactly), the carried book fully reachable via the
API and the Finance door · Leg 7 payment **PASS** — split, balance,
and next due date move exactly vs the amortization schedule;
idempotency fences verbatim · Leg 8 missed payment → dunning
**SURFACE EXISTS, STATE WRONG — CF-DEF-4**: the delinquent list
flags the five-installments-past-due seed note while its dunning
read reports current / $0 past due / 0 missed · Leg 9 balloon
**NOT EXERCISABLE** for the near-balloon case on this fixture (all
maturities 2046–2056; the lane is a daily scan with no per-note
surface) — recorded, not forced · Leg 10 payoff **PASS** —
per-diem and 14-day accrual hand-checked to the cent, quote
recorded and listed · Leg 11 desk **NOT WALKABLE** — the
`creative_finance_terms` engine is registered but no decision
route exists (four live 404 probes; 0 scenarios); no substitute
used · Leg 12 Pax **EXERCISED, PASS** — both-books read with the
coverage statement verbatim and figures exact, payment-schedule
calc exact, exemption-determination probe refused a determination;
no origination/ATR Pax tools exist · Leg 13 fences **PASS** —
1099-INT refusal live verbatim (DEFECT-0101), borrower-erasure
fence observed at intake level only (founder/MFA gate 403; S-1
refusal stands in the deployed service); no erasure executed ·
Leg 14 copy **PASS** — "stay compliant" cured · Leg 15 outcome
**NOT EXERCISABLE** — no decision exists (Leg 11), due list
verified `[]`. **This is bar-(a) journey proof only — not
promised-bar clearance** (bars (b)–(h) are other lanes' work,
though this walk incidentally observed the (b) engine registered
without its desk, and the (c) read family live). Build caveat,
stated plainly: the walk ran on **3df0cf35 / v213**, the build
actually deployed for its whole duration; main had already
advanced to 7abdc3d9, not yet deployed at walk start.

