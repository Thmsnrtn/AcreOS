# land_flipper journey walk — Legs 1–9 + Pax exercise leg (org 144, 2026-11-26)

**Spec:** none — there is no Land spec in `tests/journey/` on the walked build (specs: notes, tax, wholesale only). This walk was machine-run in the harness's staging pattern (in-machine persona scripts), not executed as a `tests/journey` spec run.
**Run id:** none — no harness run id exists for this walk. The run's identity is org 144 + this dated record + the in-machine timestamps recorded below. That absence is stated plainly; no run id is invented here.
**Started (ET):** 2026-11-26, ~02:04 ET (Part A executed ~02:10 ET / 07:10Z; Part B ~02:12–02:17 ET / 07:12–07:17Z; Part C ~02:36 ET / 07:36Z)
**Environment:** staging (deployed app, fresh dedicated org)
**Deployed image SHA:** `7610217be295e5a053fe08eb79ce09d2c68d9b7b` — staging Fly release **v196**, image `registry.fly.io/acreos-staging:deployment-01M8AG7FY4KFS2GM9SF2Y8PVXM`, verified first-hand by the walk lane via the Fly Machines API (web machine `7815642c33e248`) and an unauthenticated `branches/main` read at the same SHA. Staging `/api/version` returned `{"sha":"unknown"}` (standing limitation — build attribution rests on the Fly image GH_SHA label).
**Walk org:** id `144` — "LWALK-20261126 Land Co", provisioned `land_flipper`; persona `land_investor`; onboarding complete (fresh dedicated org, prefix `LWALK-20261126`; no other walk's org/fixtures read for content, mutated, or deleted).
**Messages / money:** TEST MODE ONLY throughout — Lob TEST key only for the letter leg; Stripe sandbox connected account (livemode false); all people are `@example.test` fixtures; zero real mail, zero real money.

> **Transcription note.** This record is a faithful transcription of the org-144 walk record originally written 2026-11-26 in the COO-side record (`hidden_files/journey-walk-land-2026-11.md`, section "HARNESS WALK — Legs 1–9 + Pax exercise leg, ONE org / ONE build (2026-11-26)"), transcribed into the repo under `docs/evidence/` to close the record-location form gap. No steps, results, timestamps, or identifiers have been invented; where the original record states a limitation (no Land spec, no harness run id, Leg 9 payment cycle staged), this transcription states it in the same terms. The Addendum at the end is clearly marked and is not part of the 2026-11-26 walk.

## Fixtures created (org 144)

| Fixture | Id | Notes |
|---|---|---|
| Persona user | `e2e_persona_walklandlw20261126` | fresh stranger-shaped session |
| Organization | 144 — "LWALK-20261126 Land Co" | provisioned `land_flipper`; persona `land_investor`; onboarding complete |
| Target county | 5 — Bastrop, TX | status `researching` |
| Seller lead | 136 — "LWALK Seller One" | `lwalk-20261126-seller-a@example.test` |
| Property UNKNOWN | 1058 — APN `LWALK-20261126-unknown-001` | no coordinates, 4.75 ac |
| Property COORDS | 1059 — APN `LWALK-20261126-coords-002` | lat 30.1106 / lng −97.3150, assessed $68,000, seller 136 |
| Offer batch | `batch_1795677036571_48wzj4` | letter 14, $23,800 draft |
| Offer letter (L-P2 failure leg) | 15 | explicit content, $23,800, `direct_mail` |
| Mail sender identity | 11 | Lob test fixture → verified (`us_ver_a1234567891234567891`), default |
| Offer letter (L-P2 success) | 16 | `sent`, Lob `ltr_e3acf2f92d869afb` (TEST env) |
| Outward action row | 25 | `physical_mail.letter`, key `offer-letter:16`, `succeeded`, attempt 1 |
| Acquisition deal | 31 | on property 1059 → closed; parcel → `owned` |
| Listing | 11 | on property 1059; published-manual to Craigslist, then marked listed through Pax, then unpublished |
| Property Arm B | 1060 — APN `LWALK-20261126-armb-003` | counting-semantics probe parcel |
| Listing Arm B | 12 | marked listed (no target), then unpublished |
| Buyer lead (borrower) | 137 — "LWALK Buyer One" | `lwalk-20261126-buyer-a@example.test` |
| Disposition deal | 33 | on property 1059 → closed |
| Serviced note | 71 | from deal 33; $53,100, 9.5%, 120 mo, $687.10/mo, borrower 137, **active** |
| Stripe integration | 216 | org 144 → `acct_1Uc6M8K33XrNLUyE` (TEST) |
| Payment link (note 71) | `plink_1UfwvMK33XrNLUyEqJmUoQHh` | $687.10 — staged for the parent browser act at walk time, NOT paid by the walk lane (see Addendum) |
| Blind-offer scenario / decision | 11 / snapshot 17 | engine `land_deal`, pack `land_flipper` |

Scripts: `~/workspace/scratch/land-walk-20261126/` (`partA.mjs`, `partB.mjs`, `run.py`, `detach.py` adopted from the org-125 walk).

## Results

| # | Leg | Result | Observed |
|---|---|---|---|
| 1 | Stranger activation as a land investor | PASS | Provision `land_flipper` 200 (`organizationUpdated: true`), persona `land_investor`, onboarding complete, org reads back `businessType: land_flipper` |
| 2 | Target a county | PASS | `POST /api/target-counties {name:"Bastrop", state:"TX"}` → 201, id 5, status `researching` |
| 3 | Parcel diligence, UNKNOWN-heavy parcel (no coordinates) | PASS | Property 1058: 1 of 17 fields populated (acreage 4.75, source "Owner-entered", classification `estimate`, confidence 70); the other 16 are explicit gaps, every one with reason `not_looked_up` (flood zone, wetlands, wildfire, soil, septic, buildable %, slope, road/water/power access, broadband, owner, PLSS, legal description, land cover, ag value). Nothing fabricated, nothing blank-without-explanation |
| 4 | Parcel diligence, parcel with coordinates | PASS | Property 1059: 5 of 17 populated — acreage (Owner-entered), PLSS "Not in PLSS area" (BLM CadNSDI, authoritative), flood zone "Zone SHADED X" (FEMA NFHL, authoritative), soil capability "good" (USDA NRCS SDA), septic suitability "Very limited" (USDA SSURGO). The 12 gaps carry honest reasons: `lookup_failed` ×4, `no_data` ×6 (plus one more in the full body), `not_looked_up` ×2. Standing staging-egress provider caveat |
| 5 | Offer pricing + blind-offer decision path | PASS | 5a: batch → letter 14, $23,800 = 35% × $68,000 assessed, draft, batch id recorded (batch letter carries `letterContent: null` until composed — standing observation, not a defect). 5b: first attempt 422 on this lane's date-only `reviewDueAt` (walk-script error; schema requires a full ISO datetime); second attempt 422 `LAND_STATUS_REQUIRES_REVIEW` — the designed fee-simple guard (`assertFeeSimpleOrThrow`) holding the commit until land status is verified; operator verification `PATCH /api/properties/1059/land-status {landStatus:"fee", …}` → 200, reads back `fee`; commit retry → 200, `decisionSnapshotId: 17`, `scenarioId: 11`, decidedAt 2026-11-26T07:36:17.833Z. DB cross-check: `scenarios` row 11 — `engine_id: "land_deal"`, subject property 1059, org 144; `decision_snapshots` row 17 — `strategy_pack_id: "land_flipper"`, `kind: "offer"`, `review_due_at: 2027-02-26`, gradeable predictions (`total_cost` 2,486,600¢, `profit` 2,941,400¢, `roi` 1.1829…) |
| L-P2 | Offer-letter mail leg (Lob TEST MODE) | PASS | Failure leg: letter 15, queued with no sender identity and no Lob key, drained back to draft with "Mail send failed (2026-11-26): AcreOS mail needs your own return address. Add one in Mail Settings and verify it before mailing from the rail."; `lobMailingId: null`. Success leg: sender identity 11 verified (Lob test fixture) and set default; org's own Lob TEST key connected (`isConfigured: true`, "Lob API key is valid"), lane `own_account`; recipient corrected to Lob's documented test fixture; letter 16 → queued → drained SENT on attempt 1: status `sent`, `lobMailingId: "ltr_e3acf2f92d869afb"`, `sentAt 2026-11-26T07:16:36.227Z`; outward_actions row 25 `succeeded`, attempts 1, `external_id: "ltr_e3acf2f92d869afb"`. Provider-side proof (Lob's own API, TEST key): `GET /v1/letters/ltr_e3acf2f92d869afb` → 200, `mail_type: usps_first_class`, `date_created 2026-11-26T07:16:36.037Z`, expected delivery 2026-12-04. **Footnote (standing): TEST mode only — this proves the product rail + provider acceptance in Lob's test environment; it does not prove a real piece mailed. R-11 stands (strictness Relaxed account-wide since 2026-11-20; restore to Normal before the first live production mailing)** |
| 6 | Deal pipeline to close | PASS | Deal 31 stages `offer_sent → accepted → in_escrow → closed`, all 200, no force, no manual parcel step anywhere in the script — property 1059 read back `owned` via API and DB (`properties` 1059, `status = "owned"`, `organization_id = 144`). The L-DEF-2 cure holding |
| 7 | Exit: list the parcel | PASS | `POST /api/listings` → 201, listing 11, `draft` |
| 8 | Listing lifecycle | PASS | Publish Craigslist → 200, result `status: "manual"`, `requiresManualAction: true`, preformattedText present (headed "LWALK-20261126 9.2 Acres - Bastrop County, TX / $59,000"); listing stays `draft`, target `manual_posting`. Mark-listed executed through Pax (see Pax leg) → `listed` with `publishedAt`, targets byte-unchanged. Syndicate → 200 with manual instructions, no "Publish it first" refusal. Channel counts: `pendingCount 0` in-sequence for listing 11, Arm B (listing 12, no target) `pendingCount 1`; `listingsPublished` 0 in every read — `listed` counts as on-market, nothing ever claims a publication that did not happen. Unpublish both → listing 11 `withdrawn`, Craigslist target `manual_action_required` |
| 9 | Sell-on-terms exit (serviced note) | PASS through payment-link mint; payment cycle STAGED at walk time (completed later — see Addendum) | Disposition deal 33 walked to `closed`, all 200. Close & Carry → note 71: principal $53,100 (= 59,000 − 5,900), 9.5%, 120 mo, monthly $687.10; schedule 120 rows; row 1 = principal 266.72 / interest 420.38, balance 52,833.28 (DB-verified, exact against the amortisation math). Originate `raw_land` → 200, note active. Re-carry → 200 `alreadyCarried: true`, same note. Operator payoff surfaces re-verified on this build (L9-DEF-1 cure holds): `POST /api/notes/71/payoff/quotes {}` → 201 (quote id `882204ce-2d4f-4fe9-98ad-32073576a24e`, `noteSystem: "serviced_note"`, principal 5,310,000¢, per diem 1,382¢, channel `operator_api`); `GET /api/notes/71/payoff` → 200 (totalPayoffCents 5,310,000, per diem 1,382¢, `engineVersion: "payoff-engine-1"`). Borrower portal: portal-link 200 → verify 200 → session 200 → payoff quote 200 (quote id `4f3075b6-59d4-439c-bdcd-f3dfdc36b151`, principalBalanceCents 5,310,000, per diem 1,382¢, 0 days accrued) → statement generate 200. Servicing rail: integration 216 seeded (disclosed fixture act, the P3-4/L9 precedent); connect status live-read `chargesEnabled: true`, `payoutsEnabled: true`; payment link minted — `plink_1UfwvMK33XrNLUyEqJmUoQHh`, $687.10, `https://buy.stripe.com/test_14A14oaYn1v21TP9rqcwg07`, test mode. No-custody proven: the link's price (`price_1UfwvLK33XrNLUyErdyl5x3W`, 68,710¢, livemode false) reads 200 on the connected account and 404 on the platform account. Pre-payment census for note 71: payments 0, applications 0. **Payment cycle: STAGED at walk time** — the hosted-checkout browser act could not be executed by the walk lane and no API route to it exists (proven in the B&H/L9 records); the cycle stood proven end-to-end on three prior builds (notes 58/61/63), not on this build at walk time |
| Pax | Pax exercise leg | PASS | After `POST /api/pax/acknowledge-disclosure` (200), exercised through `POST /api/ai/chat` (model `anthropic/claude-haiku-4.5`), each turn's own `toolCalls` as receipts. READ 1: `get_parcel_passport` on property 1058, `success: true`, coverage statement carried ("1 of 17 fields have a recorded value; the other 16 are gaps…"); Pax's answer stated 1 of 17 known, 16 gaps all `not_looked_up`. READ 2: `get_parcel_passport` on property 1059, `success: true`, coverage "5 of 17…; the other 12 are gaps"; answer named the five known fields with sources/confidences. READ 3: `get_land_payoff_quote` for note 71, `success: true`, totalPayoffCents 5,310,000, per diem 1,382¢, `recorded: false`, with the indicative/not-recorded coverage statement. RECORD-CHANGE: `mark_land_listing_listed` (`listing_id: 11`) through Pax, `success: true` — the walk deliberately did NOT mark-listed via the API; effect verified independently: API read-back listing 11 `status: "listed"`, `publishedAt: 2026-11-26T07:16:47.216Z`; DB agrees; `syndication_targets` byte-identical to the pre-Pax snapshot. No portal-post or send tool exists or was used |

**Verdict (as recorded 2026-11-26): Legs 1–8 PASS; Leg 9 PASS through payment-link mint, payment cycle STAGED, not executed; Pax exercise leg PASS.**

**Defects filed by this walk: NONE.** No leg failed. The two frictions encountered were (i) this lane's own script payloads (date-only `reviewDueAt`; a first-pass profile parser that read counts but not the gap array — both corrected in-walk and recorded where they occurred) and (ii) the designed fee-simple guard hold in Leg 5b, which is the product working as intended.

### Observation (not a defect filing)

- **LWALK-OBS-1 — OPEN.** Schedule dueDates vs note-level payment dates diverge by 7 days on note 71: the carry honoured the operator's `firstPaymentDate: "2026-12-19"` at note level (`first_payment_date` / `next_payment_date` = 2026-12-19, DB-read), but the generated `amortization_schedule` rows run on a start-date cadence (row 1 dueDate 2026-12-26, row 2 dueDate 2027-01-26 — start 2026-11-26 + 30-day months). No code was read proving which surface is authoritative for due-date display/enforcement, so this is recorded as an observation, not a defect. It blocks no leg (amounts, splits, and counts are exact on both surfaces). The Addendum below records which date the eventual posting actually advanced.

### Proof-form statement (carried from the original record)

- The Pax exercise form was satisfied by this walk (reads + one record-change through Pax, with `toolCalls` receipts and independent API/DB effect verification).
- The in-repo harness form was NOT satisfied by the original record alone, for three named reasons: (1) the record lived in COO-side records, not in the repo under `docs/evidence/` — **this transcription closes that gap**; (2) no Land `tests/journey` spec and no harness run id on the walked build — **this gap stands; it is stated plainly in the header above and is not cured by transcription**; (3) Leg 9's payment cycle was staged, not executed — **discharged later, on a different build; see the Addendum**.

---

## ADDENDUM — Leg 9 cycle completion (2026-12-01)

_This addendum is not part of the 2026-11-26 walk. The events below were completed on the CURRENT staging build (Fly v212, main `956ee3055345ce3fb8ce1fcbd943b3be9ec1337a`), not on the walked build (7610217b / Fly v196)._

The staged payment was in fact paid by Tom on 2026-11-30 ($687.10 via `plink_1UfwvMK33XrNLUyEqJmUoQHh`), but the original delivery did not post: the Connect webhook's tenant check resolved the shared test Connect account to the wrong org and refused the payment silently (defect record: `hidden_files/defect-land-webhook-posting-2026-11.md`; checkout session `cs_test_a0i5dIiRcgNvI0BFkHuAWFfJ7p9hH3dmYITN4AbKUlK08TzakSMmjsPC9F`; events `evt_3UhXw8K33XrNLUyE1z0nixo2` and `evt_1UhXwAK33XrNLUyE8StuVufW` claimed but unposted). PR #924 cured the org-scoped tenancy check. After the cure deployed, the remediation was executed:

- The surviving claim row for the checkout event was deleted and `checkout.session.completed` event `evt_1UhXwAK33XrNLUyE8StuVufW` was resent at **2026-12-01T01:05:48Z**.
- The payment posted to note 71 on staging: **payments id 6**, $687.10 (split principal $266.72 / interest $420.38, per the schedule row 1 figures verified in the walk).
- Note 71 balance moved **$53,100 → $52,833.28**.
- `next_payment_date` advanced to **2027-01-19** (the posting's actual value, as read after the remediation — this is the date LWALK-OBS-1 asked the verify-post to read).
- The paid-cycle borrower statement was generated **2026-12-01T09:19:32Z**, statement id `f4e5e2c1-5681-458a-a6f6-8e96e39d1142`, with `delivery_status: blocked_no_org_identity` — org 144 has no connected email identity, so generation is proven and delivery is gated on that identity, not on the statement machinery.

With this addendum, Leg 9's payment cycle is completed end-to-end — across two builds (mint on 7610217b / Fly v196; payment, cure, posting, and statement on the current build, Fly v212 / `956ee305`). It is not a single-build cycle, and this record does not claim it as one.
