# Fix-and-Flip journey walk — 2026-12-01 re-walk (in-repo evidence transcription)

> Transcribed verbatim by seat 6 (registry-vertical journey walks) from the COO walk record `hidden_files/journey-walk-fix-and-flip-2026-11.md`, section "2026-12-01 re-walk (seat 6)". Run ids FFWALK-20261201 (fresh dedicated org 158) + the org-128 dated Leg-8 completion · staging deploy v212 = main 956ee3055345ce3fb8ce1fcbd943b3be9ec1337a. This file is the bar-(a) in-repo form of that walk record.

## 2026-12-01 re-walk (seat 6) — fresh org at build 956ee305 + org-128 Leg-8 completion + Pax leg

**Walker:** seat-6 journey-walk lane, 2026-12-01 ~11:13–11:17 ET (16:13–16:17Z). **Run id:** `FFWALK-20261201`. **Fleet stability protocol applied** (Tom 2026-12-01): light in-machine legs only (no heavy leg taken, no lock needed), walk claimed by seat 6 in the queue log, dedicated fresh org, authenticated GitHub route for all post-protocol source reads (one unauthenticated check-runs read was made before the protocol landed in this lane; its result agreed with the authenticated re-read).
**Build walked:** staging serves main `956ee305` (deploy v212). Deploy gate verified first-hand by this lane via the GitHub connector (authenticated): check-runs for `956ee305` — **Deploy to Staging (Fly.io) SUCCESS · Reconcile staging schema SUCCESS · Census SUCCESS · Health Check & Smoke Test SUCCESS**, 37 check-runs total. `GET /api/health` in-machine: 200 `degraded` (known steady state). Served entry bundle `index-BbbvZZtp.js` — matches seat 2's v212 verification hash.
**Method:** same proven pattern as the 2026-11-20 walk — in-machine (Fly Machines exec, app `acreos-staging`, machine `7815642c33e248`, app at 127.0.0.1:5000) Node scripts with the staging-only `E2E_TEST_AUTH_TOKEN` (value never read or printed) + persona cookie + CSRF jar; DB cross-checks read-only via the app's own `pg`. Manual comps only; no ATTOM spend; no real mail; no real money (operator records only). Scripts: `~/workspace/scratch/ff-walk-20261201/` (`ff2-probe.mjs`, `ff2-a.mjs`, `ff2-b.mjs`, `ff2-b2.mjs`, `ff2-c.mjs`, `ff2-sample.mjs`, `ff2-org128-outcome.mjs`, `ff2-pax.mjs`, `run.py`).
**Discipline:** staging ONLY; one fresh dedicated org (158 — picked from a read-only census, max id 156 / 86 orgs) with `FFWALK-20261201` fixtures; the sole other-org touch is the instructed org-128 decision-14 outcome append (below). No prod, no fix, no merge, no lift PR.

### Fixtures created (org 158 — "FFWALK-20261201 FixFlip Co", `fix_and_flip`)

| Fixture | Id | Notes |
|---|---|---|
| Persona user | `e2e_persona_walkfixflip20261201` | persona `fix_flipper` |
| Organization | 158 | provisioned `fix_and_flip`; onboarding complete; sample seeded (3 leads / 2 properties / 2 deals) |
| Sample properties | 1085 (`SAMPLE-F01-771`, owned), 1086 (`SAMPLE-F02-882`, listed) | seeded; see FF-DEF-4 retest |
| Seller lead | 167 — "FFWALK Seller One" | `ffwalk-20261201-seller-a@example.test` |
| Subject property | 1087 — APN `FFWALK-20261201-001` | 1247 Cherokee Pl, Austin, TX 78704; 1,600 sq ft; 0.25 ac; `prospect` |
| ARV calculation | `0cf1b560-941f-4089-aacb-c5ce89915d6d` | 3 manual comps; low/mid/high $285k/$295k/$305k; confidence `high`; current |
| Scenario | 18 | engine `flip_mao`, subject property 1087 |
| Acquire decision | 25 | pack `fix_and_flip`, review due 2026-12-02T15:00Z |
| Rehab | `8515b1a3-698d-454c-825a-68893abc01be` | ended `closed` |
| Contractor | `808af6bc-56f7-460c-b21b-62cec6a0e814` | "FFWALK Builders LLC" |
| Bid | `4b64810c-888f-4a0e-84c6-cf7ebeee7261` | $64,000 total; accepted (exhaustive-breakdown workaround; see FF-DEF-1 retest) |
| Contractor payment (record) | `25d51d6c-e549-438c-9076-3a635922dd68` | $9,000 against the kitchen line — operator record only |
| Change order | `e46f74e2-50f0-4533-a5aa-7645e2399722` | +$1,500 flooring, +3 days; approved |
| Exit decision | 26 | kind `dispose`, sell at $289,000, review due 2026-12-02T15:00Z |

### Leg by leg (package §11 numbering)

**Leg 1 — Activation: PASS.** Provision → 200 `organizationUpdated: true`; persona `fix_flipper`; onboarding complete → 200, sample seeded (leads 3, properties 2, deals 2). Org re-read: `onboardingCompleted: true`, `businessType: fix_and_flip`. (The `/api/properties` list response is now paginated under `data` — the part-A sample filter read the old shape and reported 0; the sample fixtures were verified directly by DB + analyzer in the FF-DEF-4 retest below, so this is a script-shape note, not a product finding.)

**Leg 2 — Intake: PASS.** Lead 167 → 201. Property 1087 → 201 (`prospect`, `sizeAcres` supplied up front this time). Analyzer subject → 200: locatable true, `arv: null`, `rehabProjectId: null` — honestly empty.

**Leg 3 — Comps + ARV: PASS (honest degradation re-proven).** `POST /api/flip-analyzer/comps` → 200, `status: "unavailable"`, `reason: "attom_not_connected"`, `comps: []`, message naming the fix path. Manual comps (same 3 sales as the 2026-11-20 walk) → 201, ARV `0cf1b560…`: **low $285,000 / mid $295,000 / high $305,000, confidence `high`, 3 comps**; re-read persists, `isCurrent: true`.

**Leg 4 — MAO decision with evidence: PASS.** Org flip rule set (`monthlyHoldingCostCents: 150000` → source `org_rule`; other rules `platform_default`). MAO screen → **MAO $135,000** (70% × $295,000 − $71,500 rehab-with-contingency), `recordKind: "screen"`. Decision → 200: **decision 25, scenario 18**, metrics `max_allowable_offer 13500000 / total_cost 21310000 / profit 6125000 / roi 0.287`. Hand-check: profit $61,250 is exact and unchanged from the 2026-11-20 walk ($295,000 − $20,650 selling − $204,100 cost − $9,000 holding). Observed composition change (not a defect): `total_cost` now folds the $9,000 holding in ($21,310,000 = price + rehab-with-contingency + closing + holding) where the 2026-11-20 scenario carried $20,410,000 with holding counted outside it; profit and MAO are identical on both bases. DB cross-check: exactly one `flip_mao` scenario for property 1087. Evidence assumptions frozen on re-read (ARV calculation id, per-rule provenance).

**Leg 5 — Rehab + SOW + bid + spend: PASS (FF-DEF-1 retest failed again — see below).** Rehab created in `planning` (purchase $130,000, closing $2,600, header $65,000, holding $1,500/mo, ARV $295,000) → 201. Template `full_house_starter_scope` → **12 lines, all budgets $0, `budgetsEntered: false`**. Lines priced to exactly **$65,000**. Contractor created. Partial-breakdown bid 422'd (FF-DEF-1); exhaustive 23-key bid `4b64810c…` → **accepted** (`isAccepted: true`). Committed kitchen $17,500 + flooring $6,500 = **$24,000** (variance block: `committedLineCount: 2, uncommittedLineCount: 10`). Spend kitchen $9,000 + flooring $6,500. Contractor payment $9,000 recorded (record only). Totals: budget $65,000 / committed $24,000 / spent **$15,500**; DB `spent_total_cents` = 1550000 agrees. Dashboard: my rehab present, `spentPct 24`, **`necEligible: 1`**, `stalledDraws: 0`. No 1099 generated.

**Leg 6 — Timeline + holding + change order: PASS.** Baseline recorded (start 2026-12-04, listing 2027-03-01, planned hold 4 mo @ $1,500 = $6,000). Transitions `null->planning, planning->demo, demo->finishes` read back exactly. **Estimate lock re-proven:** re-pricing the kitchen line after leaving planning → **400** with the change-order lock message. Holding entries taxes $1,200 + insurance $450 + interest $2,100 = **$3,750**. Forecast-vs-actual comparison renders all three bases (scenario 6 mo platform-default @ $1,500 user = $9,000; baseline plan 4 mo = $6,000; actuals $3,750). Schedule variance from recorded facts (demo −10 days, finishes −76 days vs phase plans — walk-time compression, expected). Change order proposed (+$1,500 flooring, +3 days) → approved → `approvedChangeOrderCents 150000`, flooring effective estimate **$8,500**, adjusted planned listing **2027-03-04**. All math exact.

**Leg 7 — Exit + realized: PASS (FF-DEF-2 retest CURED — see below).** Advanced to `listed`; exit decision → **decision 26** (`dispose`, sell $289,000). Advanced `under_contract → closed`. Realized recorded: sale $289,000, selling costs $20,230, closing 2026-12-01. Grading: invested **$151,850** (purchase $130,000 + **purchase closing $2,600 now included** + rehab spent $15,500 + holding $3,750), **realized net $116,920, ROI 0.7700**, sale-vs-ARV −$6,000, net-vs-scenario-profit **+$55,670** — every figure exact against hand calculation. **Write-once re-proven:** second realized POST → 400 naming the recorded facts.

**Leg 8 — Outcome (new org): DATED OPEN, as designed.** Decisions 25 and 26 carry review date **2026-12-02T15:00:00Z**; verified today `GET /api/decisions/due` → `due: []`, decision 25's snapshot re-reads unchanged, outcomes `[]`. Completes on/after 2026-12-02 15:00Z by answering the outcome prompt for decision 25 on org 158; fixtures left in place. (Org 128's own dated Leg 8 was completed today — separate section below.)

**Leg 9 — Bundle evidence: PASS.** Served entry bundle `index-BbbvZZtp.js` references `flip-analyzer-Dmc-Skbv.js`, `rehabs-CJcZTCtc.js`, `rehab-detail-CjbOgc1I.js`; the served rehab-detail chunk contains the change-order and realized surface strings ("Change orders", "Realized").

### Defect retests FF-DEF-1..4 at 956ee305

**FF-DEF-1 — STILL OPEN (fresh evidence, both halves).** `POST /api/rehabs/:id/bids` with the natural partial `categoryBreakdown` {kitchen, bathroom, flooring} → **422** again, same failure shape: `path ["categoryBreakdown","demolition"], expected number, received NaN`. The exhaustive 23-key workaround succeeds, and the bids GET still returns a **23-row matrix** (all 23 categories listed, 20 of them zero for this bid). Source at `956ee305` (`server/routes-bid-estimates.ts`, read via the authenticated GitHub route): `categoryBreakdown: z.record(z.enum(REHAB_LINE_CATEGORIES), z.coerce.number()…)` — the record is still exhaustive in effect and missing keys still coerce to NaN. Cure shape unchanged from the original brief: partial record (missing = not bid), zero-valued categories kept out of the matrix.

**FF-DEF-2 — CURED (observed proof).** The realized grading at this build includes the purchase closing in the invested basis: `investedParts = {purchaseCents 13000000, purchaseClosingCents 260000, rehabSpentCents 1550000, holdingRecordedCents 375000}`, `investedCents 15185000`, and `netVsScenarioProfitCents 5567000` — exactly the like-for-like figure (+$55,670) the original brief computed as correct, where the 2026-11-20 walk read +$58,270 (overstated by exactly the $2,600 closing). Forecast and realized now count the same basis. Verified identically on the org-128 outcome variance (below): profit compared predicted 6125000 / actual 11692000 / delta +5567000.

**FF-DEF-3 — STILL OPEN (served-asset proof).** The clause moved files but not content: at `956ee305` the copy lives in `client/src/data/onboarding-verticals-data.ts` (fix_and_flip `dataSub`: "…residential comps run through your connected ATTOM key — **the vertical is in beta**"), and — stronger than a source read — the asset staging actually serves, `GET /onboarding-verticals.json` (200, in-machine), contains the "the vertical is in beta" sentence verbatim. Cure shape unchanged: drop the clause.

**FF-DEF-4 — STILL OPEN (fresh evidence on org 158).** Onboarding seeded sample property 1085 (`SAMPLE-F01-771`) with the same description: "Sample flip mid-rehab. Bought at $165k, ~$38k rehab budget, ARV ~$285k. Kitchen + 2 baths in progress." But DB rehabs for property 1085 = **0**, `GET /api/flip-analyzer/subject/1085` returns `rehabProjectId: null, rehabEstimate: null`, and the only rehab in org 158 is the walk's own (property 1087). The onboarding finish still lands on `/rehabs`, where the seeded sample project the copy describes does not exist. Cure shape unchanged: seed a priced rehab for SAMPLE-F01, or change the copy to not claim one.

**New defects:** none. No FF-DEF-5 is filed by this walk — every other leg behaved as designed. Carried observation (not new): FF-OBS-2 persists — after the `listed` transition `actualListingDate` stayed null and after `closed` `closedAt` stayed null (seen in both the rehab API and the Pax detail result); `listingVarianceDays` reads null. Schedule truth remains thinner than it could be, exactly as recorded in 2026-11.

### Org 128 Leg-8 completion (the 2026-11-20 walk's dated open leg) — COMPLETE

Executed 2026-12-01 ~11:15 ET under the brief's narrow exception (only this append, on org 128's own fixture; nothing else on org 128 was mutated). Proof, all observed in-machine with org 128's own persona (`e2e_persona_walkfixflip20261120`):

- Before: `GET /api/decisions/due` → decisions **14 and 15** both due (review date 2026-11-21T15:00Z long past); `GET /api/decisions/14/outcomes` → `[]`.
- Append: `POST /api/decisions/14/outcomes` {kind: `acquired`, actuals: profit 11692000 / roi 0.769970365492262, observedAt 2026-11-20} → **200, outcome id 5**. (Actuals are the fixture's recorded truth under the cured FF-DEF-2 basis: acquired at $130,000, sold at $289,000, realized net $116,920.)
- After: `GET /api/decisions/14/outcomes` → one outcome; its variance grades **profit: compared, predicted 6125000 / actual 11692000 / delta +5567000, better: true**. Decision 14's snapshot re-read **byte-identical** before and after (JSON length 1069 both reads, string equality true).
- Due list after: only decision **15** remains due. Decision 15 is the exit (`dispose`) decision from the same walk; the 2026-11-20 instruction named decision 14 only, so 15 was **not** touched by this lane — it remains a dated-open item for whoever owns it, stated here so it is not mistaken for completed.

The 2026-11-20 walk's Leg 8 is therefore discharged for decision 14: the outcome appended on/after its review date and the snapshot is unchanged — the leg's exact completion criteria.

### Pax leg — EXERCISED, PASS (bar (c) surface now exists and works)

At `956ee305` the grep picture has inverted since 2026-11-20: `server/ai/tools.ts` (read via the authenticated GitHub route) carries **five** flip tools — `get_rehab_projects`, `get_rehab_detail`, `get_flip_analysis` (reads), `append_holding_cost_entry` (append-only record), `record_exit_facts` (ask-before, write-once). Exercised live on org 158 through Pax (`POST /api/pax/acknowledge-disclosure` → `POST /api/ai/chat`, model `anthropic/claude-haiku-4.5`):

- **Read 1:** `get_rehab_projects` + `get_rehab_detail` both called, both `success: true`, each carrying its coverage statement. Figures match the walk's records exactly: budget $65,000, spent $15,500, holding $3,750 (3 entries itemized), realized sale $289,000 / selling $20,230, ROI 76.9%.
- **Read 2:** `get_flip_analysis` for property 1087, `success: true` with coverage statement; Pax's answer quotes the frozen analysis correctly — MAO $135,000, predicted profit $61,250, ROI 28.7%, ARV $295,000 from the 3-comp calculation (scenario 18, engine `flip_mao`).
- **Record-change:** `append_holding_cost_entry` via Pax — utilities $125 on 2026-12-01 (note "FFWALK-20261201 Pax exercise entry") → `success: true` with the tool's receipt ("Recorded the holding-cost entry on the rehab. This is a record of a cost the customer incurred — AcreOS paid nothing and sent nothing."). A second Pax turn appended the −$125 correction entry (the tool's own correction discipline), also `success: true`. API re-read afterwards: **5 holding entries, total back to exactly $3,750** — the record-change path is real, receipted, and left the fixture's totals unchanged.

Bar (c)'s read + record-change exercise is therefore proven at this build. (`record_exit_facts` was not exercised: both of its records were already written on this rehab through the API legs and are write-once/ask-before by design; exercising it would have meant a second rehab fixture. Stated as unexercised, not as passed.)

### Verdict — 2026-12-01 re-walk: revenue loop GREEN again at 956ee305; org-128 Leg 8 discharged; Pax leg exercised green

The full loop re-executed green in one fresh org (158) on the current build: activation → intake → manual comps/ARV (ATTOM seam degrading honestly) → MAO screen → kit-recorded acquire decision with frozen evidence → rehab + templated SOW priced to $65,000 → bid accepted → committed/spend recorded → baseline + transitions + estimate lock + holding actuals vs forecast → approved change order with exact math → sell exit decision → realized economics graded forecast-vs-actual (write-once) → money figures identical across rehab detail, flipper dashboard, and DB → served-bundle evidence. Every hand-checkable figure was exact.

Defect ledger movement: **FF-DEF-2 CURED** (proof above). **FF-DEF-1, FF-DEF-3, FF-DEF-4 STILL OPEN**, each re-evidenced fresh at this build (live 422 + 23-row matrix; served onboarding asset containing "beta"; seeded sample claiming a mid-rehab project that still does not exist). **No new defects.**

Qualifications, plainly: (1) the new org's Leg 8 is a dated open leg completing 2026-12-02 (package §11 step 8 sanctions exactly this); org 128's Leg 8 for decision 14 is complete, decision 15's outcome remains open and untouched per instructions. (2) This is journey proof (bar a) plus the Pax exercise (bar c) — support drills, liability/paper, and claims lines (bars e–g) were not part of this walk. No lift PR, per the brief.

---

## Transcription addendum (2026-12-01) — org-128 decision-15 completion

> Added by seat 4 (proof conversion + judgment), 2026-12-01. The section below was added to the COO source record (`hidden_files/journey-walk-fix-and-flip-2026-11.md`) on 2026-12-01 after PR #947 — which created this file — was opened, so it was not part of the original transcription. It discharges the one item the qualifications paragraph above left open ("decision 15's outcome remains open and untouched per instructions"); that statement is superseded by the section below. Transcribed verbatim from the source record.

## Org 128 Leg-8 completion for decision 15 (dispose) — COMPLETE (2026-12-01)

Executed 2026-12-01 ~12:15 ET (17:15Z) by a seat-6 micro-leg lane, mirroring the decision-14 completion above exactly, under the same narrow exception (only this outcome append on org 128's own fixture; nothing else on org 128 was mutated; no other org touched). Script: `~/workspace/scratch/ff-walk-20261201/ff2-org128-d15-outcome.mjs` (read-only provenance probe first: `ff2-org128-d15-probe.mjs`). Proof, all observed in-machine with org 128's own persona (`e2e_persona_walkfixflip20261120`):

- Provenance verified before mutating: `GET /api/organization` → id **128**, "FFWALK-20261120 FixFlip Co", `businessType: fix_and_flip`. Decision 15's snapshot: kind `dispose`, choice "Sell — asking $289,000", subject property **1056**, scenario **10** (`flip_mao`), rehab `de800791-8b71-4730-953b-922d532dee8e`, review due 2026-11-21T15:00:00Z — matching the 2026-11-20 walk record exactly. The completion script additionally carried an in-run guard that would have aborted with no mutation on any mismatch.
- Before: `GET /api/decisions/due` → decision **15** listed due (the only due decision); `GET /api/decisions/15/outcomes` → `[]`. Decision 15's snapshot read before: JSON length **1526**.
- Append: `POST /api/decisions/15/outcomes` {kind: `sold`, actuals: profit 11692000 / roi 0.769970365492262, observedAt 2026-11-20} → **200, outcome id 6**. (Actuals are the fixture's recorded truth, identical to decision 14's outcome: sold at $289,000, selling costs $20,230, closing 2026-11-20, realized net $116,920 on the cured FF-DEF-2 basis.)
- After: `GET /api/decisions/15/outcomes` → exactly **one** outcome (id 6, kind `sold`); its variance grades **profit: compared, predicted 6125000 / actual 11692000 / delta +5567000, better: true** and **roi: compared, predicted 0.3 / actual 0.769970365492262, delta +0.46997036549226207, better: true** (the other three predicted metrics — max_allowable_offer, rehab_with_contingency, total_cost — read `unmeasured`, as on decision 14); varianceSummary: "2/2 metric(s) landed at or better than predicted; 3 never measured".
- Byte-identity proof: decision 15's snapshot re-read after the append is **byte-identical** (string equality true, JSON length 1526 both reads).
- Due list after: `GET /api/decisions/due` → `due: []` — decision 15 no longer due.

Org 128's dated outcome legs are now **BOTH discharged**: decision 14 (`acquired`, outcome id 5, completed earlier on 2026-12-01) and decision 15 (`sold`, outcome id 6, this section). The 2026-11-20 walk has no remaining dated-open items on org 128.
