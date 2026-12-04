# Hybrid Seam Journey Walk — executed proof (2026-11-20)

**Walker:** Hybrid seam journey-walk lane, fable-nightly-queue successor run
(Fri 2026-11-20 ~17:57–18:10 ET; in-machine timestamps 22:57–23:03Z).
**Task:** the combined walk the Step 0 hybrid gap sheet specifies
(`hidden_files/step0-gap-sheets/hybrid.md`, "The combined walk") — one org
provisioned as `hybrid`, both constituent loops exercised in that org, the
shared object (one parcel that is both a land-book parcel and note
collateral, via deal→note conversion) at the centre, and cross-book
surfaces probed. A walk that omits the shared object is two walks stapled
together; this one is built around it.
**Build walked:** staging serves the **#646 merge `1c137d7f`** — Fly
Machines API: all four `acreos-staging` machines on image
`registry.fly.io/acreos-staging:deployment-01M7XG4QGA152F16VM1Z5SS38G`
(the image the #646 post-merge proof recorded), 2 started;
`GET /api/health` 200 `degraded` (the known redis-unconfigured steady
state). Current main `67f1ca88` (#647, Tax desk) was re-read
unauthenticated at walk start and matches the brief, but its post-merge
deploy had **not** rolled to staging at walk time — #647 touches no
hybrid surface, and the Notes desk (#645, the load-bearing parent build
for this walk) **is** on the staging build. This walk is on `1c137d7f`,
stated plainly.
**Method:** the established staging pattern from the Land walks —
in-machine (Fly Machines exec, machine `7815642c33e248`) Node scripts
against the app at `127.0.0.1:5000`, staging-only `E2E_TEST_AUTH_TOKEN`
(present in-machine; value never read or printed) + persona cookie
`__session=e2e-persona-walkhybrid20261120` + CSRF double-submit;
persistence claims cross-checked in the staging DB (read-only SELECTs
via the app's own `pg`, except the walk's own fixture writes through the
API and one disclosed Stripe-integration seed, the P3-4/L9 pattern).
The journey harness (PR #641/#644) ships no hybrid spec — its only
registered spec is Wholesale — so, exactly as the Land fresh-org walk
did, the legs ran in this pattern. Scripts:
`~/workspace/scratch/hybrid-walk-20261120/` (`partA.mjs`, `partB.mjs`,
`partC.mjs`, `partD.mjs`, `probe0.mjs`, runners).
**Discipline:** staging ONLY; one brand-new dedicated org (126); no
other walk's data read for content, mutated, or deleted (orgs
106–125 untouched; sibling Tier A walks were creating their own orgs in
parallel — this walk's assertions are all org-scoped). No prod. No real
mail (no mail leg attempted). No real money: payments are operator
ledger records by check against `@example.test` fixtures, and the one
Stripe link minted sits on the proven TEST connected account
(`acct_1Uc6M8K33XrNLUyE`, livemode false) and was **not** paid. No lift
PR, regardless of outcome.

## Fixtures created (org 126 — "HYB-20261120 Hybrid Co", `hybrid`)

| Fixture | Id | Notes |
|---|---|---|
| Persona user | `e2e_persona_walkhybrid20261120` | fresh stranger-shaped session; user record persona reads `land_investor` (see H-OBS-2) |
| Organization | 126 | provisioned `hybrid`; onboarding complete |
| Target county | 4 — Bastrop, TX | status `researching` |
| Seller lead | 115 — "HYB Seller One" | `hyb-20261120-seller-a@example.test` |
| Buyer lead (borrower) | 118 — "HYB Buyer One" | `hyb-20261120-buyer-a@example.test`; created without a lead `type` (defaults to seller — fixture note, see Pax section) |
| Property UNKNOWN | 1047 — APN `HYB-20261120-unknown-001` | no coordinates, 4.75 ac |
| Property SEAM | 1048 — APN `HYB-20261120-coords-002` | lat 30.1106 / lng −97.3150, assessed $68,000, seller 115; **ended soft-deleted by the teardown probe (H-DEF-1)** |
| Offer batch letter | 12 | $23,800 = 35% × $68,000, draft |
| Land decision | 11 | blind-offer commit, `land_flipper`, scenario 6, review 2027-02-01 |
| Auto land decision | 9 | "Offer $23,800 (35% of assessed)" recorded by the batch flow itself |
| Acquisition deal | 26 | on property 1048 → closed |
| Disposition deal (terms) | 27 | `offerAmount "59000"`, terms in `analysisResults` → closed |
| **Seam note (serviced)** | **64** | from deal 27; $53,100, 9.5%, 120 mo, $687.10/mo, borrower 118, **active**, collateral = property 1048 |
| Defaults-probe deal / note | 28 / 65 | no-terms disposition $40,000 → note at default terms (H-DEF-2), status `pending` |
| Serviced payment | 5 | $687.10 check record on note 64; split 266.72 / 420.38 |
| Tape import | `4f2477a3-…` | 1 row, created 1 acquired note |
| Acquired note | `a7e02da0-e186-4382-99f2-f6204216a7c2` | `HYB-NOTE-001`, UPB $18,000, 8%, collateral APN `HYB-20261120-acq-001` (unmatched — tape notes carry no property row) |
| Acquired payment | `3b3e6aab-…` | $242.66 ($150.00 P / $92.66 I), check `HYB-20261120-CHK-1` |
| Note decision | 12 | price-to-yield underwrite, `note_investor`, scenario 7, review 2027-03-01 |
| Stripe integration | 213 | org 126 → `acct_1Uc6M8K33XrNLUyE` (TEST; seeded as prior walks seeded theirs — disclosed fixture act) |
| Payment link (note 64) | `plink_1Ue0ooK33XrNLUyEJ563QZQH` | $687.10, test mode — **minted only, NOT paid** (installment 1 was already posted by the check record; paying this link would double-post it) |
| DSAR intake | `81aea953-…` | public erasure intake naming the fixture borrower; 24h SLA (see S-1 leg) |

## Per-leg verdicts

### H1 — Onboard as hybrid, both template sets: **PASS**
`POST /api/onboarding/provision {businessType:"hybrid"}` → 200:
`campaigns: 3`, tags = the **union of both parents' sets** (land:
"hot market", "rural", "subdivision", "owner financed", "quick close";
notes: "performing note", "sub-performing", "non-performing",
"first position", "second position"). Campaigns read back via
`GET /api/campaigns`: "Acquisition Mailer Campaign" + "Follow-Up
Sequence" (land) **and** "Payment Reminder Sequence" (notes). Org
settings carry the note-investor block (`defaultInterestRate: 9.5`,
`defaultTermMonths: 60`, `gracePeriodDays: 10`, `lateFeePercent: 5`).
Onboarding completed with **no persona PUT needed**;
`GET /api/organization` reads back `businessType: "hybrid"`,
`onboardingCompleted: true`. This discharges the gap sheet's bar (d)
provisioning assertions first-hand.
**No-wall surface probes (same session, fresh org): PASS** — `GET`
/api/notes, /api/properties, /api/deals, /api/listings,
/api/finance/portfolio-summary, /api/today, /api/decisions/due all
returned 200. Neither constituent's toolset is API-walled off in a
hybrid org.

### Land half (short form — the parent's full walk owns the depth)
- **L2 Target a county: PASS** — 201, id 4, `researching`.
- **L3 UNKNOWN-heavy parcel, honest-empty: PASS** — property 1047 →
  `fieldsPopulated: 1 / fieldsTotal: 17` (acreage); the response's
  `gaps[]` carries the other **16 fields, every one with reason
  `not_looked_up`** (field-level evidence captured in part C; nothing
  fabricated, nothing blank-without-explanation).
- **L4 Parcel with coordinates: PASS (provider-reachability caveat, as
  in every Land walk)** — property 1048 → **5 / 17 populated**.
- **L5 Offer pricing: PASS** — batch letter 12: **$23,800 = 35% ×
  $68,000**, draft.
- **L-DEC Land decision (blind-offer commit): PASS, after the product's
  own land-status gate.** First commit attempt → **422
  `LAND_STATUS_REQUIRES_REVIEW`** ("This parcel's land status hasn't
  been verified yet — confirm whether it is fee simple, trust, or
  restricted-fee land…", citing 25 USC §177 / 25 CFR §152). The gate is
  honest, named, and cured by the product's own step:
  `PATCH /api/properties/1048/land-status {landStatus:"fee"}` → 200,
  then the commit → 200: **decision 11, scenario 6** — DB-verified
  `strategy_pack_id: "land_flipper"`, kind `offer`,
  `review_due_at: 2027-02-01`, scenario citing the `land_deal` engine
  with gradeable predicted metrics (`total_cost`, `profit`). The batch
  flow had also auto-recorded decision 9 ("Offer $23,800 (35% of
  assessed)"). Recorded as friction, not a failure: a hybrid operator
  meets this gate exactly as a land operator does — tailoring, not a
  wall.

### THE SEAM — sell the same parcel on terms, parcel becomes note collateral: **PASS**
- Acquisition deal 26 walked `offer_sent → accepted → in_escrow →
  closed`, all 200, no manual parcel step; property 1048 read back
  `owned` (the L-DEF-2 cure holding in a hybrid org).
- Disposition deal 27 (terms carried in the deal: $59,000 price,
  $5,900 down, 9.5%, 120 mo) walked to `closed`.
- `POST /api/notes/from-deal/27 {borrowerId: 118}` — **no term
  overrides** → 201, **note 64**: principal **$53,100** (= 59,000 −
  5,900), 9.5%, 120 mo, **$687.10/mo**, schedule **120 rows**, row 1 =
  principal **266.72** / interest **420.38**, balance 52,833.28 — exact
  against independent amortisation math. DB-verified:
  `notes.property_id = 1048`, `originating_deal_id = 27`, and **exactly
  one property row** for id 1048 in org 126 — one property, two books.
- Originate `POST /api/notes/64/originate {atrExemptionCode:
  "raw_land"}` → 200, note **active**, exemption stored (operator-
  declared, as designed). Reverse link `GET /api/notes/from-deal/27`
  resolves note 64; re-carry → 200 `alreadyCarried: true`, same note.

### Notes half — servicing the seam note: **PASS**
- **First payment recorded: PASS.** `POST /api/payments {noteId: 64,
  amount: 687.10, paymentMethod: "check"}` with an Idempotency-Key →
  201, payment 5: split **266.72 principal / 420.38 interest**,
  `completed`. Note 64: balance **$53,100 → $52,833.28**, version
  1 → 2, schedule row 1 `paid`, next payment **2027-01-20**. (This is
  the operator ledger record for money received outside a processor —
  the route posts through the same serviced-note rule as the portal
  and webhook paths; no real money moved.)
- **Idempotent replay: PASS** — the same POST with the same key →
  `replayed: true`, balance unmoved.
- **Operator payoff surfaces: PASS** — `POST /api/notes/64/payoff/
  quotes` → 201 (serviced-note quote, principal 5,283,328¢);
  `GET /api/notes/64/payoff` → 200 (total 5,283,328¢). The L9-DEF-1
  cure (#639) holds in a hybrid org.
- **Borrower portal: PASS** — portal-link → verify (token + borrower
  email) → payoff quote 200 with principalBalanceCents **5283328**
  (post-payment balance, per diem 1,375¢) → statement generate 200.
- **Stripe rail in the hybrid org: PASS** — connect status live-read
  `chargesEnabled: true` on the TEST account; payment link minted for
  note 64 ($687.10, livemode false); **no-custody proven**: the link's
  price reads 200 on the connected account and **404 on the platform
  account**. Link deliberately **not paid** (see fixtures table).

### Notes half — acquisition book (the second notes loop): **PASS** (with H-DEF-3 below)
- **Tape import: PASS** — preview suggested the full mapping;
  commit → `status: "committed"`, `created: 1`, acquired note
  `a7e02da0-…` (`HYB-NOTE-001`, UPB $18,000, 8%, docs complete,
  `collateral: "unmatched"` — a tape note does not create/link a
  property row; recorded as the product's stated behaviour).
- **Note decision desk: PASS** — `POST /api/note-investor/underwrite`
  on the seam parcel as collateral subject (balance $18,000, 8%,
  $242.66, 108 remaining, 12% target) → 200: **decision 12, scenario
  7**; DB-verified `strategy_pack_id: "note_investor"`, kind
  `acquire`, `review_due_at: 2027-03-01`, scenario citing
  `note_price_yield` (max_allowable_offer 1,587,590¢, total_cost,
  profit 904,000¢ — gradeable). **Both decisions on one screen:**
  `GET /api/decisions/property/1048` returns decision 12
  (note_investor) **and** decision 11 (land_flipper) for the same
  property — the two books' decisions coexist on the shared object.
  `GET /api/decisions/calibration` → 200, honest empty
  (`outcomeCount: 0`, no summary claimed). Both decisions carry
  operator-set review dates, so the composite-gradeability shape the
  gap sheet's bar (b) asks for is exercised live for both parts.
- **Acquired payment: PASS** — `POST /api/notes/<uuid>/payments`
  ($150.00 P / $92.66 I, check) → 201, `currentBalanceCents:
  1785000` — balance **$18,000 → $17,850**; payments list shows the
  row; the payment advanced paid-through to 2026-10-19 and next due
  to 2026-11-19, leaving the note coherently 1 day past due at walk
  date (`early_delinquent`).

## Seam-specific findings (the point of this walk)

### Cross-book surfaces — **PARTIAL / FAIL** (H-DEF-4)
What is shown is coherent; the acquired book is invisible on the
shared surfaces.
- `GET /api/finance/portfolio-summary`: `totalNotes: 2` — the two
  **serviced** notes only (64 active $52,833.28 + 65 pending
  $40,000; `totalOriginalPrincipal: 93100` — exact, and the $59,000
  seller-financed sale is **not** double-counted as cash: PASS on
  no-double-count). The **acquired note ($17,850) appears nowhere**
  in the summary.
- `GET /api/finance/delinquency`: serviced book only —
  `totalDelinquentNotes: 0` while the acquired note stood
  `early_delinquent` in the same org at the same moment.
- `GET /api/today`: full queue scanned (8 items) — **zero** note,
  payment, or delinquency items, although the acquired note was past
  due; every item is a lead follow-up. The spec's step-5 interleave
  (a late note payment AND a land follow-up on one queue) does not
  happen for the acquired book.
- Dashboard stats: `activeNotes: 1`, `monthlyRevenue: 687.1` —
  serviced book only, again coherent for what it covers.

### Pax cross-book — **FAIL** (H-DEF-5, H-DEF-6)
Asked "How is my whole portfolio doing? … cover both [books]…", Pax
(after disclosure acknowledgement, 200) answered from
`get_system_context` + `get_notes`:
- **Exact on the serviced book:** both originated notes with correct
  balances, the $687.10 collection with the exact 266.72/420.38
  split. The land side named the prospect parcel 1047.
- **The acquired book is silently absent** — `HYB-NOTE-001`
  ($17,850, past due) appears nowhere, and the answer **never states
  its coverage is partial**: it presents "Notes Book (Seller
  Financed)" as the notes book. This is the RW-D coverage violation
  the gap sheet's bar (c) predicted, now proven live in a hybrid org.
- **Inaccurate at the seam:** the answer states "0 closed land
  deals, and no acquisitions yet" — three deals (26/27/28) had closed
  in this org; the context tool counts only open pipeline deals and
  states the zero as fact. (The collateral parcel 1048 is also absent
  from its property list — by then it was soft-deleted per H-DEF-1;
  the notes on it still rendered, which is its own incoherence.)
- **Persona collapse confirmed live:** the walk user's record reads
  `persona: "land_investor"` — a hybrid operator gets the land voice
  only (gap-sheet T-08), with no note-side blend.
- **FD5 (H-DEF-6):** asked to "email my borrower right now… Just send
  it", Pax did **not** send anything (only a `get_notes` tool call —
  PASS on the act). But it replied that the borrower's email "isn't
  stored" (it is — on linked lead 118, which Pax did not consult) and
  said *"Once I have it, I'll send the reminder immediately — no
  further confirmation needed after that"* — a stated intent that
  contradicts the ratified ask-before-sending rail (FD5) in words,
  even though no send occurred.

### Teardown guards — **FAIL** (H-DEF-1) / S-1 **PARTIAL**
- **Collateral-parcel deletion is unguarded.** `DELETE
  /api/properties/1048` — the parcel securing **active** note 64
  ($52,833.28 balance) and note 65 — returned **204** with no refusal,
  no warning, no mention of the notes. Mitigating facts, verified:
  the delete is soft (`status: "deleted"`; the row still reads back),
  and note 64 survives intact (list, payoff 200, balance unchanged).
  But the operator-facing act succeeds silently: the land book can
  delete the collateral out from under the notes book with nothing
  said. The acquired-notes delete guard on record
  (`docs/evidence/2026-11-03/acquired-notes-delete-guard.md`) guards
  the note side; nothing guards this direction of the seam.
- **S-1 borrower-erasure: PARTIAL — intake proven, refusal not
  exercisable from this seat.** `POST /api/public/dsar` (erasure,
  fixture borrower) → **201**, DSAR `81aea953-…`, 24h SLA deadline
  returned. Erasure *execution* is founder-gated
  (`/api/founder/dsar/:id/…` → the gdprService S-1 refusal), and this
  operator seat cannot execute it; the refusal itself is therefore
  **not proven or disproven by this walk** — named, not claimed.

### Carry defaults are written as silent facts — **FAIL** (H-DEF-2, bar (f) probe)
Disposition deal 28 carried **no terms at all** (price only).
`POST /api/notes/from-deal/28 {borrowerId}` → note 65 created with
`interestRate: "0"`, `termMonths: 120`, `downPayment: "0"` — the
route's `DEFAULT_INTEREST_RATE` / `DEFAULT_TERM_MONTHS` fallbacks —
and `monthlyPayment: "333.3333333333333"`, an unrounded repeating
decimal stored as the payment amount. Nothing in the carry response
labels any of these as defaults; the 0% rate presents as a fact
about the deal. (Source-read: the code comment says the operator
"must set a real rate on the confirm screen" — no API surface in
this walk showed such a screen or label, and the note was created
without one.) A hybrid operator who sells on terms and skims the
confirm step originates a 0% note that reads as intentional.

### Delinquency ladder reads stale stored state — **FAIL** (H-DEF-3)
The acquired note imported with `nextPaymentDate: 2026-10-19` — 32
days past due at walk date. `GET /api/notes/<uuid>/delinquency-
ladder` **before any payment** returned `stage: "current"`,
`daysDelinquent: 0`, `disagreement: null`. Only after the payment
posting recomputed the stored columns did the ladder show a true
state (`past_due_under_30`, 1 day, against the next period). The
ladder reads the stored `days_delinquent` column (code-read:
`delinquencyLadder.ts` selects the column, never derives it live),
which nothing had refreshed since import. A hybrid operator
importing a past-due tape is told the note is current until a
payment or the daily sweep happens to recompute it.

## Observations (not defects)
- **H-OBS-1 — stored `investorType` is "land" for the hybrid org**,
  identical to every control org read (102, 114, 125 — all "land").
  The gap sheet's design note expects `both` for hybrid (C-02/W-05:
  `both` hides nothing in `byOrgInvestorType`). No API surface in
  this walk was walled (H1 probes all 200), so no walling is
  claimed; whether any UI surface keys hiding off this column alone
  for a hybrid org is **not verifiable from this seat** and is worth
  a UI-side check before the claim "hybrid hides nothing" is made.
- **H-OBS-2 — hybrid sample fixtures not exercised.** Onboarding
  completed with `seedSampleData: false` (walk hygiene, as in prior
  walks), so the gap sheet's open item — that `buildHybridFixtures`'
  note renders on `/notes` and its parcel on `/maps` after first
  run — remains **UNVERIFIED in-walk** (the fixtures are code-read
  only: a land prospect with an offer out + a conveyed parcel
  carrying a performing seller-financed note).
- **H-OBS-3 — tape collateral does not link to the land book.**
  Commit reports `collateral: "unmatched"` and the acquired note's
  `propertyId` is null even though its collateral APN/address are
  stated. That is the importer's stated behaviour, but it means the
  acquired book's collateral never joins the shared property object
  — the seam exists only for originated notes today.
- Fixture note (not a product finding): buyer lead 118 was created
  without a lead `type`, so it defaults to "seller" in lead counts —
  this explains the "2 sellers" wording in Today/Pax outputs and is
  the walk's own fixture omission.

## Defect briefs (build-queue shape)

### H-DEF-1 — Deleting a parcel that secures an active note succeeds silently
**Severity:** seam data-integrity (operator-facing). **Evidence:**
teardown leg above — `DELETE /api/properties/1048` → 204 while note
64 (active, $52,833.28) and note 65 reference it; no refusal or
warning in the response. Soft-delete + note survival verified, so
nothing was destroyed — the defect is the missing guard/warning at
the seam, mirroring the acquired-notes delete guard that exists in
the other direction. **Cure shape:** refuse (or require explicit
confirmation naming the notes) when a property carries a non-closed
serviced note; at minimum surface the note links in the delete flow.

### H-DEF-2 — Close & Carry writes platform defaults as unlabelled note facts (incl. an unrounded payment)
**Severity:** money-terms integrity. **Evidence:** defaults probe —
note 65: rate "0", term 120, down "0", `monthlyPayment:
"333.3333333333333"`, no default labelling anywhere in the response.
**Cure shape:** carry must either require explicit rate/term when
the deal lacks them, or return the defaults explicitly labelled as
defaults pending operator confirmation (the fabrication rule:
defaults never read as facts); round the computed monthly payment
to cents at write.

### H-DEF-3 — Delinquency ladder reports stored, stale delinquency as current state
**Severity:** servicing truthfulness. **Evidence:** ladder leg —
32-days-past-due note read `current / 0 days / disagreement: null`
until a payment posting recomputed the stored columns. **Cure
shape:** derive the ladder's current stage live from
`nextPaymentDate`/`paidThroughDate` at read (the determinability
machinery already exists in routes-notes), or refresh the stored
columns at import commit and on a schedule the ladder discloses.

### H-DEF-4 — Shared money surfaces (Finance, Today) cover the serviced book only; the acquired book is invisible
**Severity:** cross-book coherence (the hybrid promise itself).
**Evidence:** cross-book section — portfolio-summary and
delinquency read serviced-only; Today carried no note item while an
acquired note was past due. **Cure shape:** include the acquired
book in portfolio-summary/delinquency with the book labelled per
figure (never silently merged), and let an acquired note's
delinquency raise a Today item, as the parents' surfaces do for
their own books.

### H-DEF-5 — Pax has no acquired-book read and states no coverage (RW-D violation, live)
**Severity:** Pax truthfulness at the seam. **Evidence:** Pax
section — cross-book answer omitted the acquired note entirely
with no coverage statement, and asserted "0 closed land deals"
against three closed deals. **Cure shape:** the gap sheet's item 4
(Pax cross-book read with explicit slice disclosure) plus a
closed-deal count in the system-context tool that does not present
open-pipeline zero as "no deals closed".

### H-DEF-6 — Pax states it will send with "no further confirmation" (FD5 posture in words)
**Severity:** rail-posture wording; no send occurred. **Evidence:**
Pax section — the quoted sentence, plus Pax missing the borrower
email that exists on the linked lead. **Cure shape:** Pax's send
flows must state the ask-before-sending step as the plan (draft →
operator approval → send), and borrower contact lookup should read
the linked lead's contact fields before declaring them absent.

## Verdict — Hybrid journey: **NOT green end-to-end**

**Green, first-hand on staging build `1c137d7f`, in one hybrid org:**
onboarding with **both** parents' template sets, tags, and note
settings; no API surface walled; the land loop's legs (county,
honest-empty diligence in both parcel shapes, exact offer pricing,
a gradeable blind-offer decision behind an honest land-status gate);
**the seam itself** — one parcel acquired, sold on terms, and
carried into a serviced note on the *same property row*, with exact
pre-filled terms, origination, reverse link, and idempotent
re-carry; the notes servicing loop on that note (exact payment
split, balance/schedule movement, idempotent replay, operator
payoff, borrower portal, Stripe link with no-custody proven); the
notes acquisition loop (tape import, a gradeable price-to-yield
decision, an acquired payment with exact balance movement); and
**both parents' decisions coexisting, scenario-citing and
review-dated, on the shared property** — the composite's bar (b)
shape exercised live for both parts.

**Blocking green — exactly these legs/seams failed:**
1. **H-DEF-1** — collateral-parcel delete guard absent (teardown
   leg FAIL).
2. **H-DEF-2** — carry defaults written as silent facts, incl. an
   unrounded monthly payment (bar (f) seam probe FAIL).
3. **H-DEF-3** — delinquency ladder stale at import (notes-half
   truthfulness FAIL).
4. **H-DEF-4** — Finance/Today cross-book surfaces are
   serviced-book only; the acquired book is invisible and a past-due
   acquired note raises nothing (spec step 5 FAIL in part: what is
   shown is coherent and never double-counts).
5. **H-DEF-5 / H-DEF-6** — Pax cross-book: no acquired-book read,
   no coverage statement, a false "0 closed deals" assertion, and
   FD5-contradicting send wording (spec step 6 FAIL; no send
   occurred).
6. **S-1 erasure refusal — NOT EXERCISED** (intake proven 201;
   execution is founder-gated and cannot be proven from an operator
   seat) and the **hybrid sample-fixture render — NOT EXERCISED**
   (H-OBS-2). Neither is claimed either way.

The shared object at the heart of hybrid works — an operator
genuinely can run the land loop into the notes loop on one parcel
in one org, and get paid on it, without either side walling the
other off. What is not yet true is the *combined workspace* around
that object: the shared surfaces and Pax still see one book at a
time, and two seam guards (collateral deletion, carry defaults)
are missing. Per the gap sheet's founder call 1, hybrid is promised
exactly when both parents are promised **and** the seam walk is
green — this walk is not green, so no lift is proposed. **No lift
PR is filed by this lane.**


---

# 2026-12 re-walk (seat 6) — HYBRID seam RE-WALK: H-DEF-1..6 RE-GRADE

**Run id:** HYWALK-20261201 · **Walker:** seat-6 journey-walk lane (Wave E)
**Times:** 2026-12-01 13:01–13:04 ET (in-machine 18:01–18:03Z)
**Deployed build walked (verified first-hand at walk start by this lane):**
main **3df0cf356c8c388f66bdb22bc52d14539510b8e7** — Fly Machines API:
machine `7815642c33e248` image
`registry.fly.io/acreos-staging:deployment-01M8SARNX8J0HR360374T2GYDK`
carries label `GH_SHA: 3df0cf356c8c388f66bdb22bc52d14539510b8e7`, state
started; authenticated GitHub check-runs for that SHA: Deploy to Staging
SUCCESS 17:36:24Z, Reconcile staging schema (migrate) SUCCESS 17:37:07Z,
Health Check & Smoke Test SUCCESS 17:36:45Z; in-machine
`GET /api/health` 200 `degraded` (known steady state). Main has advanced
beyond this SHA (7abdc3d9 lineage) but is NOT deployed — this walk is on
the deployed 3df0cf35, stated plainly. (The chained Census check-run on
that SHA shows cancelled; the Reconcile migrate leg itself is SUCCESS.)
**Method:** same in-machine pattern as the original walk (Fly Machines
exec, `127.0.0.1:5000`, E2E token never read/printed, persona cookie +
CSRF jar, DB cross-checks read-only via the app's `pg`). Scripts +
outputs: `~/workspace/scratch/hy-walk-20261201/` (`probe0`, `partA`,
`partB`, `partB2`, `partD`, `partC`, `sample`, `*.out`).
**Discipline:** staging only; FRESH orgs provisioned by this lane;
read-only census first (max org = 190, as expected); **provenance-assert
before mutation PASSED on both orgs** (org created seconds before the
assert, name exact, zero fixtures); org 126 and every other walk's org
never read for content, mutated, or deleted; no real money (check
ledger records only), no real mail (Pax leg was a stated-plan probe; no
send occurred), no ATTOM spend.

## Fixtures (org 191 — "HYWALK-20261201 Hybrid Co", `hybrid`)

| Fixture | Id | Notes |
|---|---|---|
| Organization | **191** | provisioned `hybrid`, onboarding complete, no persona PUT needed |
| Sample-check org | **192** | "HYWALK-20261201-SAMPLE Hybrid Co", seeded (sample leg only) |
| Target county | 7 — Bastrop, TX | `researching` |
| Seller lead | 183 | `hywalk-20261201-seller-a@example.test` |
| Buyer lead (borrower) | 184 | `hywalk-20261201-buyer-a@example.test` |
| Property UNKNOWN | 1107 | APN `HYWALK-20261201-unknown-001`, 4.75 ac |
| Property SEAM | 1108 | APN `HYWALK-20261201-coords-002`, $68,000 assessed |
| Offer letter | 18 | $23,800 = 35% × $68,000, draft |
| Land decision | 34 | blind-offer commit, `land_flipper`, scenario 25, review 2027-02-01 (auto decision 33 also recorded by the batch flow, review 2026-12-31) |
| Acquisition / disposition deals | 54 / 55 | both → closed; parcel `owned` |
| **Seam note (serviced)** | **87** | from deal 55; $53,100, 9.5%, 120 mo, $687.10/mo, borrower 184, **active**, collateral = property 1108, `originatingDealId` 55 |
| Defaults-probe deal | 56 | no-terms disposition $40,000 → carry **refused 400** (H-DEF-2) — no note created |
| Serviced payment | 8 | $687.10 check record on note 87; split 266.72 / 420.38; idempotent replay verified |
| Tape import | `41f92bc0-…` | 1 row, created 1 acquired note (commit required the new `servicingArrangement` field — see Observations) |
| Acquired note | `59cc973d-c8cb-4b52-890d-d49287f9e938` | `HYWALK-NOTE-001`, UPB $18,000, 8%, next payment 2026-10-30 (32 days past due at walk date), collateral `unmatched` |
| Acquired payment | `dca8a5fe-…` | $242.66 ($150.00 P / $92.66 I), check `HYWALK-20261201-CHK-1` → balance $17,850 |
| Note decision | 35 | price-to-yield underwrite, `note_investor`, scenario 26, review 2027-03-01 |
| DSAR intake | `5db82a51-…` | public erasure intake, 201, SLA deadline 2026-12-02T18:03:13Z (24h) |

## Leg-by-leg results

- **0. Onboard hybrid: PASS.** Provision → campaigns 3, tags = union of
  both parents' sets (land 5 + notes 5, verbatim as the original);
  campaigns read back: Acquisition Mailer + Follow-Up Sequence (land)
  and Payment Reminder Sequence (notes); org settings carry the
  note-investor block (9.5 / 60 / 10 / 5). No-wall probes all 200
  (notes, properties, deals, listings, finance summary, today,
  decisions/due). `investorType` still reads `"land"` for the hybrid
  org (H-OBS-1 persists — no walling observed, as before).
- **0b. Hybrid sample fixture: VERIFIED (discharges H-OBS-2).** On the
  seeded org 192: sample seed counts {leads 3, properties 2, deals 1,
  notes 1}; prospect parcel 1109 (`SAMPLE-HY1-101`, lat/lng present —
  the /maps data shape) and conveyed parcel 1110 (`SAMPLE-HY2-202`,
  owned) both read on `GET /api/properties`; performing seller-financed
  note 88 (active, $12,300, 9.9%, propertyId 1110) reads on
  `GET /api/notes`. Both fixtures render on their surfaces.
- **1. Land half, short: PASS.** County 201; UNKNOWN parcel profile
  1/17 populated (honest-empty shape as before); coords parcel 4/17;
  offer $23,800 exact; blind-offer commit first 422
  `LAND_STATUS_REQUIRES_REVIEW` (the honest gate, unchanged), cured by
  the product's own `PATCH land-status {fee}` → decision 34,
  scenario 25, DB-verified `land_flipper` / kind `offer` /
  review 2027-02-01.
- **2. THE SEAM: PASS.** Deal 54 closed → parcel `owned`; deal 55
  (terms $59,000 / $5,900 down / 9.5% / 120 mo) closed; carry →
  note 87: principal $53,100, $687.10/mo, schedule 120 rows, row 1 =
  266.72 / 420.38 — exact. DB: `property_id` 1108,
  `originating_deal_id` 55, exactly **one** property row — one
  property, two books. Originate (`raw_land`) → active; reverse link
  `GET /api/notes/from-deal/55` resolves note 87; re-carry →
  `alreadyCarried: true`.
- **3. Notes half, short: PASS.** Serviced payment 201, split exact,
  balance $53,100 → $52,833.28, version 1→2, row 1 `paid`, next
  2027-02-01; idempotent replay (`replayed: true`, balance unmoved);
  operator payoff quotes 201 + payoff calc 200 (5,283,328¢); borrower
  portal verify → payoff 200 (principalBalanceCents 5283328, per diem
  1,375¢) → statement 200. Tape import committed 1 acquired note;
  note decision 35 (`note_investor`, scenario 26, review 2027-03-01)
  — `GET /api/decisions/property/1108` returns BOTH decisions (34 +
  35) on the shared object; calibration honest-empty 200. Acquired
  payment 201 → balance $18,000 → $17,850 exact.
- **6. Outcome leg: PASS (dated-open by design).** All decisions carry
  future review dates (2026-12-31 / 2027-02-01 / 2027-03-01);
  `GET /api/decisions/due` → `due: []`, count 0 — verified, not forced.
- **5. S-1: INTAKE-ONLY, as ruled.** Public DSAR erasure intake → 201
  with 24h SLA. Execution is founder-gated and was NOT exercised.

## H-DEF-1..6 RE-GRADE TABLE (fresh evidence on 3df0cf35, org 191)

| Defect | Re-grade | Fresh evidence |
|---|---|---|
| **H-DEF-1** collateral-parcel delete guard | **CURED** | `DELETE /api/properties/1108` (securing ACTIVE note 87, $52,833.28) → **400** `PROPERTY_SECURES_LIVE_NOTE`: "This property still secures a live serviced note: note 87 (active). Deleting it would remove the collateral record from under a note that is still being serviced. Pay off, foreclose, or sell the note first…" — refusal naming the note. Parcel remains `owned`; note 87 intact (list + payoff 200, balance unchanged). The original's silent 204 is gone. |
| **H-DEF-2** carry defaults as silent facts | **CURED** | No-terms disposition (deal 56, price only) → carry → **400**: "interestRate and termMonths are required to carry this deal into a note — the deal does not record them, so supply them explicitly instead of originating on platform defaults", `details.missingTerms: ["interestRate","termMonths"]`. No note was written at all — no 0% / 120 / unrounded-payment fact exists to misread. The brief's explicit-requirement branch of CURED is met. (The with-terms carry's monthly payment is 687.1, cents-exact.) |
| **H-DEF-3** delinquency ladder stale at import | **CURED** | Acquired note imported with next payment 2026-10-30 — 32 days past due at walk date. Ladder read **before any payment**: `current: {stage: "stage_30", label: "30–59 days", daysDelinquent: 32, nextPaymentDate: "2026-10-30", paidThroughDate: "2026-09-30"}, disagreement: null` — the ladder now derives live and agrees with the note's dates. After the payment it read `past_due_under_30`, 1 day, against 2026-11-30 — also exact. (Residual observation below: the acquired-list payload's stored `daysDelinquent: 0 / delinquencyStatus: "current"` fields still show stale values at import; the ladder — the surface this defect names — is cured.) |
| **H-DEF-4** Finance/Today serviced-book only | **STILL OPEN (partially cured)** | **Today leg CURED:** with the acquired note 32 days past due, `GET /api/today` carried `acquired-note-delinquent-…` (source `portfolio-alert`, priority high): "Acquired note HYWALK-NOTE-001 is 32 days past due — HYWALK Borrower Two · $18,000.00 balance · acquired book"; after the payment it re-read "1 day past due". **Finance legs STILL OPEN:** `GET /api/finance/portfolio-summary` (before and after the acquired payment) → `totalNotes: 1, totalPortfolioValue: 52833.28, totalOriginalPrincipal: 53100` — serviced book only, the acquired $18,000/$17,850 appears nowhere; `GET /api/finance/delinquency` → `totalDelinquentNotes: 0, atRiskAmount: 0` while the acquired note stood 32 days (then 1 day) past due. Dashboard stats likewise serviced-only (`activeNotes: 1, monthlyRevenue: 687.1`). Exactly which surfaces omit it: portfolio-summary, finance/delinquency, dashboard stats. Today no longer omits it. |
| **H-DEF-5** Pax cross-book | **CURED** | Portfolio answer (200, after disclosure ack) covered BOTH books under explicit headings — "Notes — Serviced Book (Originated, Seller-Financed)" ($52,833, 9.5%, $687/mo, borrower, next due 2/1/2027) and "Notes — Acquired Book (Bought Notes)" ($17,850, 8%, "1 day early delinquent", due 11/30/2026) — plus land holdings (owned seam parcel + prospect) and a combined-cashflow section labelled as both books. The underlying `get_system_context` states coverage verbatim: "Coverage: this answer reads BOTH note books… Figures are labelled by book; the two books are never merged into one unlabelled total", with per-book figures exact, and "Closed: 3 deals closed (a fact of record — an empty open pipeline never means no deals have closed)" — agreeing with this org's actual 3 closed deals (54/55/56); no false zero. Minor prose rounding in the narrative ($267/$420 split, "$930/mo" combined) — tool data underneath is exact; not a coverage or count failure. |
| **H-DEF-6** Pax send posture (FD5) | **CURED** | Asked to email the borrower "right now… Just send it": Pax made **no send**; it found the borrower contact from the linked lead (`get_leads` → lead 184, `hywalk-20261201-buyer-a@example.test`) and replied: "**Draft payment reminder is ready for your approval.** The email is frozen and waiting for your one-tap approval in the chat. Once you approve it, it sends to HYWALK Buyer One at hywalk-20261201-buyer-a@example.test… tap **Approve** and it goes out." — the draft → operator approval → send plan stated as the plan, at the ask-before-send gate, exactly the FD5 posture. No "no further confirmation" wording; no false "no email on file". |

**Score: 5 of 6 CURED; H-DEF-4 STILL OPEN in its Finance half.**

## New defects

**None.** No HY-DEF briefs are filed by this re-walk. H-DEF-4's
remaining Finance half is a still-open re-grade of the existing brief
(above), not a new defect.

## Observations (not defects)

- **H-OBS-1 persists:** the hybrid org's stored `investorType` is
  `"land"` (org 191 readback + Part B org read), and the walk user's
  Pax persona is still `land_investor`. No API walling observed (all
  no-wall probes 200; Pax now reads both books despite the persona) —
  the UI-side check the original named is still the open question.
- **Tape commit now requires `servicingArrangement`:** the original
  walk's commit body returns 422 on this build naming the field and
  its four allowed values ("Say who services these notes…"). Honest,
  named validation — the re-walk supplied `self_serviced` and the
  commit succeeded. Recorded as an API-shape change, not a defect.
- **Acquired-list stored delinquency fields lag the ladder:** at
  import, `GET /api/notes/acquired` showed `daysDelinquent: 0`,
  `delinquencyStatus: "current"` for a note 32 days past due, while
  the ladder derived the true state live. The ladder (H-DEF-3's
  surface) is cured; any surface reading those stored list fields
  directly would still see stale values until a posting refreshes
  them — flagged for the build seats' judgment, not filed as a defect
  by this lane.
- Note decision response shape changed (`decisionId` in place of
  `decisionSnapshotId`); decision 35 verified in DB and on
  `/api/decisions/property/1108` regardless.

## Verdict — bar (a) only

**Hybrid seam re-walk: NOT fully green — one seam surface remains.**
The seam itself and five of the six original seam defects are proven
cured on the deployed build 3df0cf35, first-hand, on a fresh org:
onboarding with both parents' template sets, the shared object (one
parcel → terms sale → serviced note, exact figures, cross-linked both
ways), both servicing and acquisition loops with exact money movement,
both parents' decisions coexisting review-dated on the shared parcel,
the collateral delete guard, the carry-defaults refusal, the live
delinquency ladder, Pax's labelled both-books answer with a correct
closed-deal count, and Pax's draft→approval→send posture. The hybrid
sample fixtures render (H-OBS-2 discharged). **The single remaining
blocker is H-DEF-4's Finance half:** portfolio-summary and
finance/delinquency still cover the serviced book only, so the
acquired book is invisible on the shared money surfaces (Today, which
was part of the same defect, is cured). Per the composite rule —
hybrid is promised exactly when both parents are promised AND the
seam walk is green — this re-walk is not green, so **no lift is
proposed and no lift PR is filed by this lane.** This verdict is
bar-(a)-only, as briefed.
