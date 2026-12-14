# Bar scorecard — 15 verticals and the platform (2026-12-07)

A read-only, evidence-cited score of main at `26ebdac41`. Four independent auditors read the repo with no tests, no database and no staging access. The coordinating session then spot-checked the three most consequential claims against code and Actions history: the onboarding guard, the Notes walk verdict, and the production deploy history.

## Reconciliation with the desk's canonical tally (added after the desk audit, comment 7491337695 on #1193)

The desk holds the canonical bar text and a unit tally of **136 items**: 120 vertical items (15 × (a)–(h)) plus 16 platform items. Latest tally entry: Entry 47, 2026-12-04.

| Status | Items | Share |
|---|---|---|
| PROVEN | 40 | 29% |
| BUILT-UNPROVEN | 30 | 22% |
| OWED | 49 | 36% |
| FOUNDER-GATED | 17 | 13% |

**0 of the 15 verticals are at PROMISED.** That is the canonical progress measure: **29% of bar items proven, 51% built.**

**Launch subset (54 items):** PROVEN 22 (41%) · BUILT-UNPROVEN 15 · OWED 10 · FOUNDER-GATED 7.

The percentages below measure a *reconstructed* nine-criterion bar with (h) excluded. They are internally consistent, but they are not the same bar, and they should not be compared one-to-one with the desk's tally.

**Correction (N1), Notes.** The only Notes walk *in the repo* is the FAIL record. The desk holds a full harness re-walk on the build carrying the #701 fix: 14/14 PASS, fresh org 139, main `94c831f3`, run `walk-notes-2026-11-23-2069ad7f`. It scored note (a) PROVEN on 2026-11-23 and still counted it PROVEN on 2026-12-04. So "re-walk Notes" is discharged desk-side. What remains owed is placing that record in the repo, with its SHA and run id. Canonical (a) requires the record in the repo, so until then the claim rests on a desk-side record. This session has not seen it first-hand.

**Definitional note, (d).** This document's (d) is stricter than the desk's canonical (d), which covers onboarding copy, checklist, fixtures, provisioning and the CJ-expansion walk. The desk scores the registry verticals' (d) items BUILT-UNPROVEN, not NOT MET. The FD1-guard finding below still holds structurally.

## Method

**Promised bar (a)–(h): canonical.** The desk holds the text in `promised-bar-2026-11.md` (Step 0, 2026-11-19). It is not on main, and its header still reads "DRAFT for Tom's ratification". The desk posted this summary on #1043 (comment 7491287612):
- **(a) Journey proof, in-repo.** The full journey is walked green on staging on a fresh dedicated org, using the harness pattern, with the record written into `docs/evidence/` (run id, timestamp, image SHA, each step's result). Simulation legs carry a footnote.
- **(b) Code evidence at DECIDED (gradeable).** `verticalReadiness` measures `decided`: a production surface, reachable from a customer surface, records a gradeable `decision_snapshot` citing a scenario from an engine that declares the vertical. No reliance on `FD1_CORE_ON_SURFACED_EVIDENCE`.
- **(c) Pax wiring.** The vertical's signature objects are first-class Pax tools, covering both reads and the record changes its loop needs. The (a) walk exercises one read and one record change through Pax, with receipts.
- **(d) Onboarding and first-run.** This means:
  - per-vertical onboarding copy and finish destination;
  - a checklist in the vertical's vocabulary;
  - seeded sample fixtures;
  - provisioned templates that actually install;
  - a green CJ-expansion walk.
- **(e) Support drills.** The money, stuck, "Pax told me X" and data-wrong moments are each resolved or escalated inside the ratified clock, with receipts.
- **(f) Liability/paper pass.** The vertical's regulated edges are named, and AcreOS stays the tool, never the regulated actor. Terms needs are either met or listed as a founder item.
- **(g) Claims.** Every outward claim traces to a claims-register line proven by (a)–(f). No claim rests on `surfaced` evidence.
- **(h) Landing graduation eligibility.** (a)–(g) are met and Tom makes the promotion call. This item is FOUNDER-GATED by definition.

**How this document's criteria differ.** The nine criteria below were reconstructed from usage before the canonical text was posted. They approximate (a), (b), (c), (e), (f) and (g). Two differ from the canonical text:
- (d) is scored as stranger proof only, which is narrower than the canonical (d).
- (h) is excluded, though canonically it is FOUNDER-GATED for all 15.

The scores below are kept as originally measured; the desk tally above is the canonical measure.

**Criteria per vertical.**
- V1: public claim honest.
- (a): the walk.
- V3: the walk's named defects are cured on main.
- (b), (c), (d), (e), (f), (g) as above.

That is 9 scored criteria.

**Scoring.** MET = 1, PARTIAL = 0.5, NOT MET = 0. A verdict marked "NOT MET/UNKNOWN" counts as 0. UNKNOWN is excluded and counted.

**Platform criteria.** The G0/H0 exit conditions (`roadmap-2026-10.md:140-145`), the public-readiness survives-the-stranger list (`public-readiness-plan-2026-09-29.md`), owner actions K1–K20, the operational proofs, tenancy, production currency and the defect registry.

## Result

**No vertical, and not the platform, is at the full bar.**

| | Score | Fully MET criteria |
|---|---|---|
| All 15 verticals | **61%** (56% with UNKNOWN counted as 0) | |
| Core 5 (public) | **71%** | 3–4 of 9 each |
| Registry 10 | **57%** | 2–5 of 9 each |
| Platform | **≈20%** | 2 MET + 2 sub-items; 6 PARTIAL; 17 NOT MET (11 wait first on a founder action); 1 UNKNOWN |

| Vertical | Score | MET | UNKNOWN | Biggest gap |
|---|---|---|---|---|
| residential_wholesaler | 78.6% | 4 | 2 | (d)/(e) staging proof; a signed e-sign document leaves `esign_status` pending |
| tax_lien_deed | 78.6% | 4 | 2 | Its decision desk is not proven live; the real Lob send is simulation only |
| commercial | 75.0% | 5 | 1 | Outcome leg dated 2027-03-01; no support drills |
| land_flipper | 68.8% | 4 | 1 | Walk assembled across builds; LWALK-OBS-1 open |
| buy_and_hold | 68.8% | 4 | 1 | No liability pass; tenant personal-data erasure question |
| note_investor | 62.5% | 3 | 1 | Only the FAIL walk is in the repo; the desk holds a 14/14 PASS re-walk (see N1), so (a) is PROVEN desk-side. Recomputed with (a) MET: 75% |
| hybrid | 62.5% | 4 | 1 | Walk not green; the H-DEF-4 dashboard-stats half is open |
| fix_and_flip | 61.1% | 5 | 0 | 3 fixes not re-walked; no liability pass; no scoped claim |
| short_term_rental | 56.2% | 3 | 1 | No STR Pax tools (the walk's Pax leg failed); STR-DEF-3 open |
| multifamily | 56.2% | 3 | 1 | Desk not walked; no opex tool; engine label still says DSCR |
| mobile_home | 56.2% | 3 | 1 | No `rent_component` writer, so the lot-rent split always refuses |
| creative_finance | 55.6% | 3 | 0 | Desk route has no client caller (stuck at underwritten); Pax is read-only |
| developer | 55.6% | 3 | 0 | Pax read-only, not live-exercised; no drills |
| subdivider | 50.0% | 3 | 0 | No scoped claim; Pax read-only |
| agent_investor | 44.4% | 2 | 0 | Own-book desk has no client caller; commission setup is API-only |

## Structural findings

1. **Bar (d) is unreachable for the 10 registry verticals while FD1 holds.**
   - `server/services/businessTypeMaturityGuard.ts` (commit `9fd05cb53`, 2026-12-06) refuses, with a 422, any org adopting a `registry_only` type it does not already hold. It is enforced in onboarding, persona and organization routes.
   - This is FD1 working as decided. It also means every owed re-walk must use the existing walk orgs (157, 159, 160, 190, 193, …).
   - A stranger proof needs a founder lift.
2. **FD1 also bears on canonical (a), not just (d).** Canonical (a) requires a walk "on a fresh dedicated org". The FD1 guard refuses new registry-only orgs, so a canonical (a) proof or re-walk for any of the 10 registry verticals is impossible while FD1 holds; only re-walks on grandfathered orgs are possible. Whether those count is a founder/desk call.
3. **Production is about 7.5 weeks behind staging.**
   - Last successful production deploy per Actions: 2026-10-16 (`86c08921f`). The 10-17 runs all failed, and `deploy.yml` has had 0 manual dispatches (verified via `gh api`).
   - This is consistent with the standing "no production deploy until at the bar". It also means the 2026-10-30 sign-in outage fix is not in production by this route.
   - A deploy outside Actions would not be visible here.
4. **The debt floors moved backwards** against the roadmap baseline.
   - Production LOC went from 855,971 to 998,224 and tables from 727 to 770.
   - `supportAgent.ts` grew from 5,807 to 7,654 lines, and open P2 defects from 18 to 24 (target ≤9).
   - Founder routes are flat at 81 (target ≤70).
5. **Bookkeeping drift.**
   - The defect registry stops at DEFECT-0292 (mid-October) and its summary is off by one.
   - No owner-action (K-item) tracker exists past the roadmap.
   - The evidence ladder still says creative_finance is `surfaced` (it measures `underwritten`).

## What closes the gaps, by who can close it

- **Agent-buildable (code), cheapest first.**
  - Client callers for the creative-finance and agent-investor decision desks: each takes a vertical to `decided`.
  - STR Pax tools; the hybrid dashboard stats; the mobile-home `rent_component` writer; the multifamily opex tool and the DSCR label.
  - The commission setup screen; the wholesale e-sign status update.
  - Scoped claims in `evidenceLadder.ts` for every vertical.
  - The defect-registry catch-up.
- **Staging proof (agent, on existing orgs).**
  - Place the desk's Notes re-walk record in the repo; the re-walk itself is done (N1).
  - Re-walks for fixes not yet walked (fix-and-flip, multifamily and mobile_home desks, developer, agent_investor).
  - Live support-drill observation for the five core verticals.
- **Founder actions.** DNC provider (K6), S3 plus a restore drill (K3), Lob live key (K7), SES/DKIM (K8), uptime probe secrets, LLC/counsel (K11), design partners (K16), k6 tier targets, the step-away drill, a real-iPhone run, and the production deploy itself.
- **Founder decisions.**
  - Whether bar (d) applies to registry verticals under FD1.
  - Whether Tax's simulated mail counts.
  - The canonical (a)–(h) text.

---

The four auditor reports follow verbatim. Every verdict there carries its path:line evidence.


---

<!-- auditor report: core -->

## Appendix — Core-vertical readiness scorecard — main 26ebdac41 (read-only audit, 2026-12-07)

Repo: `/tmp/claude-0/s/131952826852/scratchpad/wt-score`. All paths below are relative to it. Nothing was run. No tests, no DB.

## What the bar letters mean (from the repo)
The bar definition is **not in the repo**. It lives in `hidden_files/step0-gap-sheets/<vertical>.md` (cited at `docs/evidence/2026-12-03/buy-and-hold-journey-walk.md:70` and `docs/evidence/2026-12-01/hybrid-journey-walk.md:6`), and the "scorecard Entry NN / §25" it uses is in hidden_files too (`docs/evidence/2026-12-03/wholesale-journey-walk.md:52`).

What the repo text does establish:
- (a) = staging journey walk. Source: `docs/evidence/2026-12-03/buy-and-hold-journey-walk.md:441` ("promised bar (a)").
- (b) = decision desk with the pack credited. Sources: `docs/evidence/2026-12-01/hybrid-journey-walk.md:392`, and `mobile-home-journey-walk.md:494` ("a decision citing its scenario + review date with the pack credited").
- (c) = Pax tool family. Sources: `tests/unit/paxTaxCertificateTools.test.ts:2` ("T7 — the Pax tax-certificate tool family (promised bar item (c))") and `tests/unit/paxFlipTools.test.ts:2`.
- (d) = CJ-expansion / onboarding proof. Source: `buy-and-hold-journey-walk.md:366` ("CJ-expansion: a stranger can start, work, and finish the vertical's core job in one org"). The note starter templates count as "bar item d" (`docs/evidence/2026-11-22/notes-journey-walk.md:16`).
- (e) = support drills. Source: `docs/evidence/2026-11-25/land-support-drills-ld-def1-cure.md:3` ("`land_flipper` promised bar item (e)").
- (f) = liability / "paper pass". Sources: `docs/evidence/2026-11-24/buy-hold-support-drills.md:14` ("the paper pass (bar item (f))") and `tests/unit/noteAssignmentCopyCure.test.ts:2-4` ("Note bar-(f) cure … paper-pass-note-2026-11.md").
- (e)–(g) together are listed once, in `docs/evidence/2026-12-01/fix-and-flip-journey-walk.md:90`: "support drills, liability/paper, and claims lines (bars e–g)".
- (g) = scoped claim. Source: `docs/evidence/2026-12-01/commercial-journey-walk.md:7` ("against the scoped claim (g)"). In code, (g) is `verticalEntry(..., { scopedClaim })` in `shared/governance/evidenceLadder.ts:92-99`.
- (h) is never defined. It appears only inside the range "bars (b)–(h)" (`docs/evidence/2026-12-01/agent-investor-journey-walk.md:8`, `:561`) → **UNKNOWN** for every vertical.

## Facts shared by all five verticals
- **V1 (public claim).** All five verticals are `maturity: "core"`:
  - `shared/business-types.ts:157` (land_flipper), `:176` (note_investor), `:302` (residential_wholesaler), `:372` (buy_and_hold), `:681` (tax_lien_deed).
  - `MATURITY_REQUIRES.core = "decided"` (`shared/business-types/readiness.ts:104`).
  - The overclaim baseline is `0` (`tests/unit/verticalReadiness.test.ts:154`).
  - The founder-exemption register is empty (`verticalReadiness.test.ts:189`).
  - The public demotion table is empty (`shared/business-types/publicClaims.ts` header, `verticalReadiness.test.ts:820,845,874`).
  - So a core vertical that is not measured `decided` turns the test red. The test was not run here; this is a static read.
- **Pack credit.** Each production desk passes `strategyPackId` as a string literal:
  - `server/routes-data-intelligence.ts:450` (land), `server/routes-note-underwriting.ts:54`, `server/routes-wholesale-underwriting.ts:92`, `server/routes-buy-and-hold-underwriting.ts:47`, `server/routes-tax-underwriting.ts:56`.
  - All are mounted (`server/routeManifest.ts:238,239,304,306`).
  - All have routed client pages (`client/src/App.tsx:769,878,929,1170`).
- **Gradeable.** None of the five ladder entries carries a caveat (`evidenceLadder.ts:228,234,240,241,271`). `verticalReadiness.test.ts:755-761` requires a "not yet gradeable" caveat exactly when a vertical is decided but not gradeable, so all five are gradeable.
- **(e) support drills.** Every vertical has a drill set plus a cured resolver defect. Each cure is visible in code as a support-only `*_view` tool in `RESOLVER_TOOL_NAMES` (`server/ai/paxSupportResolver.ts:105`ff) and dispatched in `server/ai/supportAgent.ts:3230-3570`. **Every drill set is LOCAL ONLY.** The live-LLM staging observation is a named residual in every set, and the support clock is UNRATIFIED (`docs/evidence/2026-11-24/tax-support-drills-t9-def1-cure.md:10`). So (e) is PARTIAL for all five.
- **(g) scoped claim.** `scopedClaim` is used once in the repo, by multifamily (`evidenceLadder.ts:280-281`). No core vertical has one. The public tier word for core is "full workflows" (`client/src/pages/landing/copy.ts:154`). Several walks recorded scope limits that live only in code comments and never reach a public surface (wholesale `business-types.ts:296-300`, tax `:672-680`). Whether a core vertical needs a (g) line depends on the hidden gap sheet → UNKNOWN. Those comment-only scope limits are flagged per vertical below.
- **Templates at signup.** Provisioning now installs each vertical's workflow templates (BH-2 cure, `server/services/onboarding.ts:625-679`, commit `05e64e85e`). All five core types render as onboarding choice cards (`client/src/pages/onboarding-v2.tsx:125-160`, the `maturity === "core"` filter).
- **First-value CTA.** The pinned `FirstValueCta` exists only for land and notes (`client/src/components/today/FirstValueCta.tsx:57,80`).
- **How the walks provisioned orgs.** Every walk used the E2E-persona API path (provision → complete), not a real Clerk signup through the browser UI.

---

## land_flipper
| Criterion | Verdict | Evidence | Missing for MET | Who can close it |
|---|---|---|---|---|
| V1 public claim | MET | `business-types.ts:157`; `verticalReadiness.test.ts:279-285` pins `decided` via `routes-data-intelligence.ts`; `:860-878` pins the lift | — | — |
| V2 (a) walk | PARTIAL | Latest: `docs/evidence/2026-11-26/land-journey-walk.md` (org 144). Legs 1–8 + Pax PASS (`:57`). The Leg 9 payment cycle was staged, then finished on a **different build** with a founder-paid payment (`:72-84`). No `tests/journey` Land spec and no run id (`:3-4`, `:69`). Earlier walks: org 125/129 (`business-types.ts:139-147`, hidden) | A Land harness spec plus a single-build run in which Leg 9 is paid without the founder | Agent (write `tests/journey/specs/land.ts`) + staging walk (the hosted checkout needs a browser act) |
| V3 defects cured | MET (open observation) | **L-DEF-2** cured: `server/storage/dealRepo.ts:67,245`, re-verified in the walk at `:48`. **L9-DEF-1** cured: `server/routes-notes.ts:1395,1495`, re-verified at `:51`. **Webhook tenancy defect** (hidden defect-land-webhook record, PR #924) cured: `server/webhookHandlers.ts:1717,1773`. **LD-DEF-1** (drills) cured: `supportAgent.ts:3230-3265`. **LWALK-OBS-1** (schedule due dates vs note dates differ by 7 days) is still OPEN with no code reference (`land-journey-walk.md:63`) | Decide which surface is authoritative for LWALK-OBS-1 and fix the other | Agent |
| V4 (b) desk | MET | Code: `routes-data-intelligence.ts:450`. Live: snapshot 17, `strategy_pack_id: "land_flipper"`, gradeable (`land-journey-walk.md:48`) | — | — |
| V5 (c) Pax | MET | 6 cases in `server/ai/tools.ts:2598-2623`. Live: 3 reads + `mark_land_listing_listed`, all with receipts (`land-journey-walk.md:52`). Test: `tests/unit/paxLandTools.test.ts` | — | — |
| V6 (d) stranger | PARTIAL | Leg 1 provisions a stranger-shaped persona through the API (`:46`). The UI wizard leg is in `tests/e2e-customer-journey/signup-to-first-value.spec.ts:462-470`, but its comment is stale (still says land is "beta"). Land `FirstValueCta` exists (`FirstValueCta.tsx:57`). Leg 9 needed the founder to pay. No (d)-labelled Land record exists | A (d) record: browser signup → first value with no founder act | Staging walk |
| V7 (e) | PARTIAL | `docs/evidence/2026-11-24/land-support-drills.md` + LD-DEF-1 cure (`2026-11-25/...ld-def1-cure.md:45`): local form; the live-LLM observation is a residual | Live resolver run on staging | Staging walk |
| V7 (f) | NOT MET / UNKNOWN | No land paper pass in the repo. Only note and fix-and-flip paper passes are referenced (`tests/unit/noteAssignmentCopyCure.test.ts:4`). R-11 (Lob strictness) is still open (`business-types.ts:154-156`) | Land paper pass; restore Lob strictness | Agent (draft) + founder (legal); R-11 = founder/external |
| V7 (g) | UNKNOWN | No `scopedClaim` (`evidenceLadder.ts:228`) | Gap-sheet definition | Founder |
| V7 (h) | UNKNOWN | Not defined anywhere | — | — |

## note_investor
| Criterion | Verdict | Evidence | Missing for MET | Who can close it |
|---|---|---|---|---|
| V1 public claim | MET | `business-types.ts:176`; register emptied on 2026-11-20 (`verticalReadiness.test.ts:145-148`); `evidenceLadder.ts:234` | — | — |
| V2 (a) walk | **NOT MET** | The **only** in-repo walk is `docs/evidence/2026-11-22/notes-journey-walk.md`: **Verdict FAIL** (`:28`), 13/14 steps; "Bar item (a) stays unproven until the defect is fixed and the walk re-run" (`:36`). **No re-walk record** after the N-DEF-1 fix (searched `docs/` for walk-notes, notes re-walk and notes journey; searched git log). The walk also never touches the note decision desk. The hybrid walk exercised the notes loops (`docs/evidence/2026-12-01/hybrid-journey-walk.md:140-184`) but is not green (`:394-410`) | Re-run `tests/journey/specs/notes.ts` on staging and land the PASS record. Add a desk step | Staging walk (spec exists) + agent (add desk step) |
| V3 defects cured | PARTIAL | **N-DEF-1** cured in code: `server/services/notePaymentMath.ts:412-427` (paid-through date wins over origination), commit `f40a2e900` (#701), but **not re-proven on staging**. **N9-DEF-1** cured: `supportAgent.ts:3515,3570`. Hybrid defects that touch notes (H-DEF-3/4/5/6): cure markers at `server/services/notes/delinquencyLadder.ts`, `server/services/finance/acquiredBook.ts`, `server/ai/notesTools.ts` and `tests/unit/paxCrossBookCoverage.test.ts` (not deep-verified). O-1 (IRR-to-date 561% on a young note, `notes-journey-walk.md:47`) is unresolved as a decision | Staging re-walk proving N-DEF-1; a decision on O-1 | Staging walk; founder/agent for O-1 |
| V4 (b) desk | MET | Code: `routes-note-underwriting.ts:54`; page `App.tsx:878`. Live (hybrid org): decision 12, `strategy_pack_id: "note_investor"`, `note_price_yield`, gradeable (`hybrid-journey-walk.md:170-176`) | — (no live desk evidence in a notes-persona org) | — |
| V5 (c) Pax | MET | `tools.ts:2649-2700,2830` (reads + `move_note_acquisition_stage` + `set_note_servicing_arrangement`). Live: `get_notes` with a receipt (`notes-journey-walk.md:25`). Tests: `paxNotesTools.test.ts`, `paxNoteServicingArrangementTool.test.ts`. The notes walk exercised no record-change tool live | Live record-change through Pax | Staging walk |
| V6 (d) stranger | PARTIAL | Starter templates installed on a fresh org (`notes-journey-walk.md:16,49`). CJ4 front door: desktop clean PASS; mobile **flaky** (`docs/evidence/2026-11-09/cj4-closeout-2026-11-09.md:16-27`). Notes `FirstValueCta` exists (`FirstValueCta.tsx:80`). The journey it leads into is FAIL | A clean mobile CJ4 run + a green journey | Staging walk / agent (flake) |
| V7 (e) | PARTIAL | `docs/evidence/2026-11-23/notes-support-drills.md:6` (LOCAL ONLY); N9 cure `2026-11-24/...n9-def1-cure.md:159`. The S-1 realdb pin was skipped locally (`notes-support-drills.md:34`) | Live resolver run | Staging walk |
| V7 (f) | PARTIAL | Paper pass exists (hidden `paper-pass-note-2026-11.md`). In-repo cures: NT-F3 (`tests/unit/noteAssignmentCopyCure.test.ts:2-14`) and NT-F2 (`tests/unit/noteTapeScopeDeclaration.test.ts:11`). Other findings' status unknown | Land the paper-pass record in the repo with a disposition for each finding | Agent + founder |
| V7 (g) | UNKNOWN | No `scopedClaim` | — | Founder |
| V7 (h) | UNKNOWN | — | — | — |

## residential_wholesaler
| Criterion | Verdict | Evidence | Missing for MET | Who can close it |
|---|---|---|---|---|
| V1 public claim | MET | `business-types.ts:302`; `verticalReadiness.test.ts:835-849` | — | — |
| V2 (a) walk | MET (PARTIAL in form) | Latest: `docs/evidence/2026-12-03/wholesale-journey-walk.md`. Ten steps PASS on one org and one build (`:105`). The Pax receipt and Leg-6 pre-state gaps were closed on org 212 (`:109-118`). The **blast send half was not re-run** and stands on the org-106 proof from 2026-11-18 (`:76`). Not a harness run id (`:43`). "Whether the scorecard line flips … is the desk's call" (`:105`). Earlier: `docs/evidence/2026-11-05/wholesale-journey-walk.md` is the script; the 2026-11-18 walk is hidden | Re-run the blast send under a verified identity on the current build; a harness run id | Staging walk (identity act) |
| V3 defects cured | PARTIAL | No XX-DEF filed by the walk. **WS-DEF-1** (drills) cured: `supportAgent.ts:3434-3504`. Two unfiled product observations are still **open in code**: (1) assignment status does not auto-advance when the document is signed; (2) `esign_status` stays `pending` (`wholesale-journey-walk.md:85,105`). A grep found no write-back to `contractAssignments` on signature completion | Write signature completion back to the assignment and `esign_status` (or file a defect) | Agent |
| V4 (b) desk | MET | `routes-wholesale-underwriting.ts:92`. Live: decision 43, `wholesale_mao`, outcome graded (`wholesale-journey-walk.md:68,89`) | — | — |
| V5 (c) Pax | MET | 10 cases in `tools.ts:2525-2567` (incl. `record_buyer_blast_response`). Receipts: `wholesale-journey-walk.md:97,111-112`; `docs/evidence/2026-12-01/wholesale-pax-exercise.md` | — | — |
| V6 (d) stranger | PARTIAL | Step 1 activation on a fresh org with no sample data (`:62`). The contract chain needs a disclosed fixture act (capturing the tax identity) before steps 5–6 can run (`:56`). No wholesale `FirstValueCta`. No (d)-labelled record | A stranger first-value record; a first-value CTA | Agent (CTA) + staging walk |
| V7 (e) | PARTIAL | `docs/evidence/2026-11-24/wholesale-support-drills.md:14-19`: payout-honesty **UNPROVEN**, dashboard-average **UNPROVEN**; WS-DEF-1 cured (`2026-11-25/...ws-def1-cure.md:74`); local only | Prove or retract the two UNPROVEN legs; live run | Agent + staging walk |
| V7 (f) | UNKNOWN | No wholesale paper pass in the repo. The walk exercised compliance gates (IL block / CA warn: `wholesale-journey-walk.md:72-76`), but that is not a paper pass | Paper pass | Agent + founder |
| V7 (g) | UNKNOWN (flag) | `business-types.ts:296-300` says the lift's "HONEST SCOPE" excludes several legs. That is a comment only and is now stale (the 2026-12-03 walk covered them) | Decide whether a (g) line is needed; refresh the comment | Founder / agent |
| V7 (h) | UNKNOWN | — | — | — |

## buy_and_hold
| Criterion | Verdict | Evidence | Missing for MET | Who can close it |
|---|---|---|---|---|
| V1 public claim | MET | `business-types.ts:372`; `verticalReadiness.test.ts:808-824` | — | — |
| V2 (a) walk | PARTIAL | Latest: `docs/evidence/2026-12-03/buy-and-hold-journey-walk.md`, **composed** from orgs 146 and 154 and builds 7610217b / 9821aac1. It does **not** claim a single-run, single-org, single-build execution (`:43-51`). Defects: none (`:399`). Rent-roll import path **NOT walked** (`:391-392`). No `tests/journey` BH spec (`:446-448`). Earlier: org 110 walk (2026-11-19) and `docs/evidence/2026-11-03/buy-and-hold-release.md` | A BH harness spec + single-build run; walk the rent-roll import | Agent (spec) + staging walk |
| V3 defects cured | MET | Walk: none. **BH-DEF-1** (drills) cured: `supportAgent.ts:3346-3363` (`get_tenants` deliberately excluded). The (d-iv) "zero workflows installed" finding is cured by BH-2: `onboarding.ts:625-679` | — | — |
| V4 (b) desk | MET | `routes-buy-and-hold-underwriting.ts:47`. Live: decision 20, `strategy_pack_id="buy_and_hold"` (`buy-and-hold-journey-walk.md:160-161`) | — | — |
| V5 (c) Pax | MET | `tools.ts:2444-2499` (7 tools incl. `record_rent_payment` and `generate_scheduled_rent_charges`). All 7 exercised live (`:421-424`, `:491-494`). `paxBuyHoldTools.test.ts` | — | — |
| V6 (d) stranger | PARTIAL | "(d) onboarding ride — RIDES, in the form stated" (`:364-397`). W-01 card UNVERIFIED in the walk, but the code renders it (`onboarding-v2.tsx:131,160`). EIN detail UNVERIFIED. Rent-roll import not walked. No BH `FirstValueCta` | Browser-level onboarding observation; import path | Staging walk (+ external Stripe hosted step) |
| V7 (e) | PARTIAL | `docs/evidence/2026-11-24/buy-hold-support-drills.md` + cure `2026-11-25/...bh-def1-cure.md:53`; local only; a CI discharge is named for legs blocked by EACCES (`:78`) | Live resolver run | Staging walk |
| V7 (f) | NOT MET (open item) | Tenant-PII erasure vs ledger retention is UNVERIFIED and carried to the paper pass (`buy-hold-support-drills.md:14`). No BH paper pass in the repo | Paper pass + tenant-erasure decision | Agent + founder |
| V7 (g) | UNKNOWN | No `scopedClaim`. The Pax decision tool states "no DSCR or screening claim" (`buy-and-hold-journey-walk.md:235`) | — | Founder |
| V7 (h) | UNKNOWN | — | — | — |

## tax_lien_deed
| Criterion | Verdict | Evidence | Missing for MET | Who can close it |
|---|---|---|---|---|
| V1 public claim | MET | `business-types.ts:681`; `verticalReadiness.test.ts:408-421` | — | — |
| V2 (a) walk | PARTIAL | Latest: `docs/evidence/2026-11-24/tax-journey-walk.md`, harness run `walk-tax-2026-11-24-1092b95f`, **Verdict PASS** (`:30`), all 10 steps. But the notice send ran in **simulation** (`:11-15`); "whether Tax counts green at PROMISED on a simulated send remains the founder's/parent's call" (`:46`). simulationMode was set by a direct DB merge (`:38`). The walk **predates the max-bid decision desk** and does not exercise it (the spec has no underwrite step) | Founder ruling on simulated send; add a desk step to the spec and re-run | Founder + agent + staging walk |
| V3 defects cured | MET | **T-DEF-4** cured: `shared/tax/ledger.ts:72`, observed live (`tax-journey-walk.md:48`). **T-DEF-1** was an environment defect (staging's shared Lob test key), worked around with the org's own key (`business-types.ts:654-657`). **T9-DEF-1** cured: `supportAgent.ts:3312-3336` | — | — |
| V4 (b) desk | MET (code only) | `routes-tax-underwriting.ts:41-56` (`tax_max_bid`, pack literal); page `client/src/pages/tax/bid-desk.tsx` routed at `App.tsx:1169-1170`. **No live staging record of a tax decision snapshot** (grepped docs for `tax-lien/underwrite` and `tax_max_bid`: none) | A staging walk leg that records a tax decision | Staging walk |
| V5 (c) Pax | MET | `tools.ts:2397-2412` (4 reads + `record_tax_ledger_entry`). Live: `get_tax_certificates` read only (`tax-journey-walk.md:25`). `paxTaxCertificateTools.test.ts` | Live record-change via Pax (optional) | Staging walk |
| V6 (d) stranger | PARTIAL | Step 1 activates a fresh org (`:19`). The send leg needed a DB-side simulation flag (not stranger-reachable). No tax `FirstValueCta`. No (d) record | Stranger first-value record | Agent + staging walk |
| V7 (e) | PARTIAL | `docs/evidence/2026-11-24/tax-support-drills.md` + T9 cure (`...t9-def1-cure.md:44`); local only; support clock unratified (`:10`) | Live run; ratify the support clock | Staging walk + founder |
| V7 (f) | UNKNOWN | No tax paper pass in the repo. The GA rule is labelled "preliminary, not attorney-reviewed" (`tax-journey-walk.md:26`) | Paper pass / attorney review | Founder / external |
| V7 (g) | UNKNOWN (flag) | `business-types.ts:672-680`: "does NOT prove Lob accepting a real letters.create". A comment only; not surfaced publicly | (g) line or a founder ruling | Founder |
| V7 (h) | UNKNOWN | — | — | — |

---

## Summary
| Vertical | V1 claim | V2 (a) walk | V3 defects | V4 (b) desk | V5 (c) Pax | V6 (d) stranger | (e) | (f) | (g) | (h) |
|---|---|---|---|---|---|---|---|---|---|---|
| land_flipper | MET | PARTIAL | MET (OBS-1 open) | MET | MET | PARTIAL | PARTIAL | NOT MET/UNK | UNK | UNK |
| note_investor | MET | **NOT MET** | PARTIAL | MET | MET | PARTIAL | PARTIAL | PARTIAL | UNK | UNK |
| residential_wholesaler | MET | MET* | PARTIAL | MET | MET | PARTIAL | PARTIAL | UNK | UNK | UNK |
| buy_and_hold | MET | PARTIAL | MET | MET | MET | PARTIAL | PARTIAL | NOT MET | UNK | UNK |
| tax_lien_deed | MET | PARTIAL | MET | MET (code only) | MET | PARTIAL | PARTIAL | UNK | UNK | UNK |

\* The wholesale walk is green on one org and one build, but the blast send half rests on the 2026-11-18 proof, and the record leaves the "flip to PROVEN" to the desk.


---

<!-- auditor report: registry-a -->

## Appendix — Registry-only verticals scorecard (part A): hybrid, fix_and_flip, short_term_rental, commercial, creative_finance

Audited at main `26ebdac41` (worktree `/tmp/claude-0/s/131952826852/scratchpad/wt-score`). Read-only. I ran no tests, so "readiness test passes" below means the pinned assertions agree with the code I read, not that I watched them pass.
Paths are repo-relative. "Walk" means `docs/evidence/2026-12-01/<v>-journey-walk.md`.

## Bar letters: what the repo actually defines

The bar definition (the "gap sheets", `step0-gap-sheets/*.md`, `hidden_files/journey-walk-*`) is NOT in the repo; only references to it are. Letters pinned by in-repo text:
- **(a)**: staging journey walk. "promised-bar item (a) only — the 10-step walk" (short-term-rental walk:6-7).
- **(b)**: decision desk. "the composite's bar (b) … both parents' decisions coexisting review-dated" (hybrid walk:392). "pack credited" (agent-investor walk:554).
- **(c)**: Pax tool family. "Leg 12 — Pax leg (bar (c) exercise)" (creative-finance walk:606). "Pax creative-finance tool family (creative_finance promised bar item (c))" (server/ai/creativeFinanceTools.ts:2).
- **(d)**: onboarding/stranger proof. "The gap sheet's (d) proof form (CJ-expansion: a stranger can start, work, and finish the vertical's core job in one org)" (docs/evidence/2026-12-03/buy-and-hold-journey-walk.md:366-367). Walks file first-run defects as "bar-(d) first-run" (commercial walk:349, STR walk:362).
- **(e)**: support drills. "support drill set … bar item (e): the money moment, the stuck moment, the 'Pax told me X' moment, the data-wrong moment, and the tenant-PII fence" (docs/evidence/2026-11-24/buy-hold-support-drills.md:1-3).
- **(f)**: liability/paper (hypothesis, partly confirmed). FF walk:90 says "support drills, liability/paper, and claims lines (bars e–g)". Hybrid H-DEF-2 (silent platform-default note terms) is filed as a "bar (f) seam probe" (hybrid walk:263, 399).
- **(g)**: scoped claims line. "against the scoped claim (g): *record and analyse stays…*" (STR walk:7). The commercial walk:7 does the same.
- **(h)**: UNKNOWN. Only ever mentioned inside "bars (b)–(h) are other lanes' work". No definition found in docs/, server/, shared/ or tests/.

## Cross-cutting fact that changes (a) and (d) for all five

Commit `9fd05cb53` (2026-12-06, on main) adds `server/services/businessTypeMaturityGuard.ts:49-64`, wired at `server/routes-onboarding.ts:91-95`, `/progress` (:439) and `routes-persona.ts:98`. It refuses (422) a NEW adoption of any `registry_only` type. All five walks' Leg 1 provisioned a FRESH org as that type (e.g. hybrid walk:76 `POST /api/onboarding/provision {businessType:"hybrid"}` → 200). On main that step now fails. Consequences:
- Owed re-walks (hybrid H-DEF-4, the commercial delta, the CF desk legs, the STR Pax leg) must use an existing grandfathered org.
- A stranger-signup (d) proof is structurally impossible while FD1 (founder decision, `docs/company/founder-decisions-2026-11-12-launch-scope.md:85`) stands.

---

## hybrid (Land + notes)

| Criterion | Verdict | Evidence | Missing for MET | Who can close |
|---|---|---|---|---|
| V1 Public claim honest | MET | `shared/business-types.ts:202` registry_only → public "roadmap/not sold" (`:90-92`). Floor is `surfaced` (`readiness.ts:112`). Measured `decided` via composite (`readiness.ts:124-138`; test `verticalReadiness.test.ts:1339-1345`). Ladder `decided` (`shared/governance/evidenceLadder.ts:235`). | — | — |
| V2 Bar (a) walk | NOT MET | Latest verdict: "Hybrid seam re-walk: NOT fully green — one seam surface remains" (hybrid walk:572-592). The outcome leg is "dated-open by design" (:523-525). | A green re-walk with H-DEF-4 fully cured | Code first, then a staging walk on an existing hybrid org (fresh org now refused) |
| V3 Defects cured | PARTIAL | **H-DEF-1** CURED (walk:533). **H-DEF-2** CURED (:534). **H-DEF-3** CURED (:535). **H-DEF-5** CURED (:537). **H-DEF-6** CURED (:538). **H-DEF-4** PARTIAL: the walk found it open on Finance (:536). Since then the code cures `portfolio-summary` (`server/routes-finance.ts:1172-1203`) and `/finance/delinquency` (`:1294-1299`), plus client `finance.tsx:403` and test `acquiredBookCrossBook.test.ts`. The third surface the walk named, dashboard stats, is still serviced-only: `server/storage/workspaceActivityRepo.ts:18-24` reads `notes` only, no acquired book. Residual observation: the acquired-list `daysDelinquent` is stale at import (walk:535). | Dashboard stats must include the labelled acquired book, then staging re-proof of all three surfaces | Agent-buildable code, then a staging walk |
| V4 Bar (b) desk | MET | Composite rule: decided iff land_flipper AND note_investor decide (`readiness.ts:124-138`, test :1339-1345). Pack credit observed live: land decision 34 + note decision 35 (`note_investor`) on the shared property (hybrid walk:519-521). | — | — |
| V5 Bar (c) Pax | MET | Land + notes families dispatched in both switches (`server/ai/tools.ts:2599-2715`, `supportAgent.ts:3235-3307`). H-DEF-5 (cross-book read) and H-DEF-6 (FD5 send posture) cured live (walk:537-538). | — | — |
| V6 Bar (d) onboarding | PARTIAL | H1 PASS: "discharges the gap sheet's bar (d) provisioning assertions first-hand" (walk:75-88). This ran with an E2E persona token, not a public signup. Since 2026-12-06 a fresh hybrid adoption is refused (guard above). | A real stranger signup, impossible under FD1 | Founder action (FD1) |
| V7 (e) drills | NOT MET | No hybrid support-drill record. Drills exist only for land, tax, buy-hold, notes and wholesale (`ls docs/evidence/*/ \| grep drill`). | Drill set | Agent (local drill) / staging |
| V7 (f) liability | MET (seam probe) | H-DEF-2 "bar (f) seam probe" CURED: carry refuses missing terms (walk:534). | Full (f) scope unknown | — |
| V7 (g) claims | UNKNOWN | No scoped-claim sweep in the hybrid walk (grep "claim (g)" finds nothing). | A claim-(g) sweep | Staging walk |
| V7 (h) | UNKNOWN | Undefined in repo | — | Founder/COO must supply the definition |

## fix_and_flip

| Criterion | Verdict | Evidence | Missing for MET | Who can close |
|---|---|---|---|---|
| V1 Public claim honest | MET | registry_only (`business-types.ts:258`). Measured `decided`, the positive control (`verticalReadiness.test.ts:273-277`). Ladder `decided` (`evidenceLadder.ts:236`). Underclaims, which is honest. | — | — |
| V2 Bar (a) walk | MET (caveat) | "revenue loop GREEN again at 956ee305" (FF walk:84-88). All 9 legs walked. Org-128 Leg 8 discharged for both decisions 14 and 15 (:62-72, :98-109). Caveats: org-158 Leg 8 was left dated-open to 2026-12-02 (:47) and I found no completion record (grep "org 158" outside the walk = none). `record_exit_facts` was not exercised (:82). The walk is on build 956ee305; the later cures were not re-walked. | Optional: record org-158's outcome; re-walk on current main | Staging walk |
| V3 Defects cured | MET (code) | **FF-DEF-1** CURED in code after the walk, which had it open (:53): `z.partialRecord` at `server/routes-bid-estimates.ts:49`, absent=not-bid at :43-54. **FF-DEF-2** CURED, walk-proven (:55). **FF-DEF-3** CURED in code (walk had it open, :57): `client/src/data/onboarding-verticals-data.ts:101` has no "beta" clause, and `client/public/onboarding-verticals.json` has 0 "in beta" matches. **FF-DEF-4** CURED in code (walk had it open, :59): `server/services/onboarding/sampleSeeder.ts:357,645`. Residual FF-OBS-2: no writer of `actualListingDate` found (only readers at `server/ai/flipTools.ts:124`, `routes-rehabs.ts:638`). | Staging re-proof of the 3 code cures; FF-OBS-2 is a product call | Staging walk; agent-buildable for FF-OBS-2 |
| V4 Bar (b) desk | MET | Decided (test :273-277). Pack credit: decision 25 "pack `fix_and_flip`", scenario 18 `flip_mao` (walk table :20-21, Leg 4 :37). Writers: `server/routes-flip-decision.ts`, `routes-flip-analyzer.ts` (recordUnderwrittenDecision / recordDecision). | — | — |
| V5 Bar (c) Pax | MET | 5 tools dispatched (`tools.ts:2781-2824`); 3 reads in support (`supportAgent.ts:2828-2843`). Live exercise PASS (walk:74-82). | `record_exit_facts` unexercised | Staging walk |
| V6 Bar (d) onboarding | PARTIAL | Leg 1 PASS on fresh org 158 via E2E persona (walk:33). The (d)-type first-run defects FF-DEF-3/4 are cured in code. next-moves.md:555 still owes the "CJ-expansion fix-and-flip walk". Fresh adoption is now refused (guard). | Stranger proof, blocked by FD1 | Founder action |
| V7 (e) drills | NOT MET | None found. FF walk:90 says "support drills, liability/paper, and claims lines (bars e–g) were not part of this walk". | Drill set | Agent / staging |
| V7 (f) liability | NOT MET (unevidenced) | Same citation, FF walk:90 | (f) record | Unknown owner |
| V7 (g) claims | NOT MET (unevidenced) | Same citation, FF walk:90 | Claim-(g) sweep | Staging walk |
| V7 (h) | UNKNOWN | Undefined | — | Founder/COO |

## short_term_rental

| Criterion | Verdict | Evidence | Missing for MET | Who can close |
|---|---|---|---|---|
| V1 Public claim honest | MET | registry_only (`business-types.ts:424`). Measured `decided` since 2026-12-02 (test :446-451, :679-680). Ladder `decided` (`evidenceLadder.ts:242-249`). Client reachability: `client/src/components/rentals/bookings-panel.tsx:423`, `App.tsx:771`. | — | — |
| V2 Bar (a) walk | PARTIAL | Legs 1-7 PASS (STR walk:432-477). Legs 8 and 10 PASS in the desk re-walk (:689-716). **Leg 9 Pax "EXERCISED — FAIL"** (:283) and was never re-walked. Leg 2 seed "VERIFIED NEGATIVE" (:114); since cured in code. | Pax leg pass, plus re-proof of the Leg-2 seed | Code, then a staging walk (existing org) |
| V3 Defects cured | PARTIAL | **STR-DEF-1** CURED in code (`tests/unit/onboardingVerticals.test.ts:99`). **STR-DEF-2** CURED in code (`sampleSeeder.ts:400,771`; `sampleSeedRepo.ts:224`; `sampleSeeder.test.ts:1785`). **STR-DEF-3 OPEN**: no STR Pax tool file in `server/ai/` (no `*str*Tools.ts`), and grep "reservation" in `server/ai/` gives 0 hits. **STR-DEF-4** CURED in code by `05e64e85e` (2026-12-06): provisioning installs registry `workflowTemplateIds` (`server/services/onboarding.ts:625-680`), and `tpl_str_turnover_cleaning` is defined at `workflow-engine.ts:1927`. That only applies to orgs provisioned after the change, and no new STR org can now be provisioned. | STR Pax tool family (gap-sheet "item 6", walk:476) | Agent-buildable code |
| V4 Bar (b) desk | MET | Decision 37 under pack `short_term_rental`, scenario 28 engine `str_acquisition` (walk:697-704). Writer `server/routes-str-underwriting.ts`. | — | — |
| V5 Bar (c) Pax | NOT MET | Walk Leg 9 FAIL: Pax "denied the bookings ledger exists on an org holding 7 recorded stays" (walk:283-307, 455-461). No STR tools exist on main (above). | Read tools (stays, metrics, per-stay P&L, turnovers) plus a record path | Agent-buildable code |
| V6 Bar (d) onboarding | PARTIAL | Leg 1 PASS (:73). (d) defects STR-DEF-1/2 are cured in code but not re-walked. Fresh adoption refused. | Re-proof; stranger proof blocked by FD1 | Staging / founder |
| V7 (e) drills | NOT MET | None found | Drill set | Agent / staging |
| V7 (f) liability | UNKNOWN | None found | — | — |
| V7 (g) claims | MET (as walked) | Scoped-claim sweep: "No surface claimed or implied Airbnb/Vrbo integration … pricing, tax filing or permit compliance" (walk:325-337) | — | — |
| V7 (h) | UNKNOWN | Undefined | — | Founder/COO |

## commercial

| Criterion | Verdict | Evidence | Missing for MET | Who can close |
|---|---|---|---|---|
| V1 Public claim honest | MET | registry_only (`business-types.ts:482`). Decided since 2026-11-25 (test :677-678). Ladder `decided` (`evidenceLadder.ts:250-255`). Client `commercial-panel.tsx:157`, `layout-sidebar.tsx:619`. | — | — |
| V2 Bar (a) walk | PARTIAL | "GREEN — all ten legs walked" (commercial walk:386-423), but **Leg 10 outcome DATED-OPEN** to 2027-03-01 (:323). A "delta re-walk on [3df0cf35] is owed" (:419-423). | The outcome leg matures 2027-03-01 (or a due-today twin, as STR did); the delta re-walk | Staging walk (existing org) / time |
| V3 Defects cured | MET (code) | **COM-DEF-1** (seed has no commercial lease) CURED in code: `sampleSeeder.ts:419,822,1861-1884`; `sampleSeedRepo.ts:245`; tests `sampleSeeder.test.ts:1866`, `onboardingChecklist.test.ts:122`. Not staging-re-proven. | Staging re-proof | Staging walk |
| V4 Bar (b) desk | MET | Leg 8 PASS: scenario 23 / decision 31 "citing the `commercial_underwrite` engine under the `commercial` pack" (walk:244, 410-413). Writer `server/routes-commercial-underwriting.ts`. | — | — |
| V5 Bar (c) Pax | MET | 4 tools (`tools.ts:2725-2757`; support twins `supportAgent.ts:3392-3429`). Leg 9 PASS with receipts (walk:280). No Pax tools for CAM reconcile-generate or the late-fee proposal; the walk did not require them. | — | — |
| V6 Bar (d) onboarding | PARTIAL | Leg 1 PASS "with a bar-(d) finding, COM-DEF-1" (walk:80), cured in code. Fresh adoption refused. | Stranger proof blocked by FD1 | Founder action |
| V7 (e) drills | NOT MET | None found | Drill set | Agent / staging |
| V7 (f) liability | UNKNOWN | None found | — | — |
| V7 (g) claims | MET (as walked) | "No surface worded AcreOS as CAM arbiter or broker" (walk:332-345). Scope fence at :7-12. | — | — |
| V7 (h) | UNKNOWN | Undefined | — | Founder/COO |

## creative_finance

| Criterion | Verdict | Evidence | Missing for MET | Who can close |
|---|---|---|---|---|
| V1 Public claim honest | MET (minor ladder lag) | registry_only (`business-types.ts:557`), floor `surfaced`. Measured `underwritten` (test :452-472, :681-690). Minor: the ladder still says `surfaced` (`evidenceLadder.ts:256`). That understates and is not an overclaim; the test only pins the "closes the loop" claim (:705-711). | Optionally sync the ladder label | Agent-buildable |
| V2 Bar (a) walk | PARTIAL | "GREEN on every walkable leg — 11 legs PASS, 1 PASS-with-defect (ATR), 2 legs not walkable (desk, outcome), 1 not exercisable for its near case (balloon)" (CF walk:693-700). Legs 11 and 15 at :530, :597; Leg 9 at :484. | Desk + outcome + near-balloon legs walked | Code (desk wiring), then a staging walk (existing org) |
| V3 Defects cured | MET (code) | Commit `5891f4559` (2026-12-05). **CF-DEF-1** (seed deal↔note link): `sampleSeeder.test.ts:1511`, `creativeFinanceDefects.test.ts:55`. **CF-DEF-2** (ATR unreachable from client): `server/services/notes/originateBody.ts`, used at `server/routes-finance.ts:499`; test :33-53. **CF-DEF-3** (determination-shaped payload): test :66. **CF-DEF-4** (dunning not derived): `deriveServicedDelinquency` used at `routes-finance.ts:802`; test :86. None is staging-re-proven. | Staging re-proof | Staging walk |
| V4 Bar (b) desk | NOT MET | The desk exists server-side: `server/routes-creative-finance-decision.ts`, mounted at `server/routes.ts:1498`. No client caller: grep `creative-finance/decide` in `client/` gives 0. Test pins `decidedBy.get("creative_finance") == []` (:472). No pack credit observed. | A client surface that calls `POST /api/creative-finance/decide`; then lower the pins at test :469 and :683-686 and flip the ladder | Agent-buildable code |
| V5 Bar (c) Pax | PARTIAL | Reads only: `get_notes` both-books, calcs (walk:606-650), plus `get_note_origination_records` (`server/ai/creativeFinanceTools.ts:1-30`, `55ad71447` 2026-12-05; dispatched at `tools.ts:2665`, `supportAgent.ts:3300`). No Close & Carry, terms-desk, balloon or record-change tool. The walk says "the record-change half of bar (c) for this vertical does not exist" (:649-650). **Update 2026-12-08 (draft PR, not yet walked):** two terms-desk tools added in `creativeFinanceTools.ts`. `get_creative_finance_decision` reads the desk's recorded decision, with its terms labelled operator-stated. `structure_creative_finance_terms` runs the desk's `creative_finance_terms` engine and records nothing; it returns the balloon and the spread. Both have support twins. Still PARTIAL: no record-change tool and no live exercise. **Update 2026-12-11:** the two desk tools were exercised live on staging (post-landing walk, org 262, PASS 6/6 — desk-vs-Pax figures identical, honest null live). **Update 2026-12-11 (draft PR, not yet walked):** the record-change tool is built — `record_creative_finance_decision_change` in `creativeFinanceTools.ts`: a NEW decision through the same `recordUnderwrittenDecision` kit the desk route records with, all nine terms restated by the operator, in APPROVAL_REQUIRED_TOOLS (executes only on the human-approved replay, in the approver's name, under the desk's own authority); the earlier decision stays frozen and is superseded as the latest, never edited. No support twin (writes never get one). Still PARTIAL: the record-change tool has not been exercised live. | A live exercise of the record-change tool | Staging walk |
| V6 Bar (d) onboarding | PARTIAL | Leg 1 PASS, with a finish `/money` vs module-home `/deals` mismatch (walk:61, 697-699). Leg 2 seed PASS (CF-DEF-1 cured). Fresh adoption refused. | Stranger proof blocked by FD1 | Founder action |
| V7 (e) drills | NOT MET | None found | Drill set | Agent / staging |
| V7 (f) liability | PARTIAL (incidental) | Leg 13 fences PASS: 1099-INT refusal, borrower-erasure fence at intake only (walk:561). Leg 4/5 Dodd-Frank/ATR framing. | A defined (f) scope | — |
| V7 (g) claims | MET (as walked) | Leg 14 copy PASS, "stay compliant" claim gone (:652). Pax "scoped-claim guard holds" (:641). | — | — |
| V7 (h) | UNKNOWN | Undefined | — | Founder/COO |

---

## Summary

| Vertical | V1 claim | V2 (a) walk | V3 defects | V4 (b) desk | V5 (c) Pax | V6 (d) | (e) | (f) | (g) | (h) |
|---|---|---|---|---|---|---|---|---|---|---|
| hybrid | MET | NOT MET | PARTIAL (H-DEF-4 dashboard stats) | MET | MET | PARTIAL | NOT MET | MET (seam) | UNKNOWN | UNKNOWN |
| fix_and_flip | MET | MET (caveat) | MET (code; 3 not re-walked) | MET | MET | PARTIAL | NOT MET | NOT MET | NOT MET | UNKNOWN |
| short_term_rental | MET | PARTIAL (Pax leg FAIL) | PARTIAL (STR-DEF-3 open) | MET | NOT MET | PARTIAL | NOT MET | UNKNOWN | MET | UNKNOWN |
| commercial | MET | PARTIAL (outcome dated 2027-03-01) | MET (code) | MET | MET | PARTIAL | NOT MET | UNKNOWN | MET | UNKNOWN |
| creative_finance | MET | PARTIAL (desk/outcome unwalkable) | MET (code) | NOT MET (underwritten) | PARTIAL | PARTIAL | NOT MET | PARTIAL | MET | UNKNOWN |

Agent-buildable next steps, cheapest first:
1. Wire a client caller for the CF desk (V4 → decided).
2. Build the STR Pax read family (STR-DEF-3).
3. Add the acquired book to hybrid dashboard stats (H-DEF-4 residue).
4. Build CF record/desk Pax tools.

Staging re-walks must use existing grandfathered orgs because of the 2026-12-06 FD1 guard.


---

<!-- auditor report: registry-b -->

## Appendix — Registry-only verticals B: readiness scorecard (main 26ebdac41, 2026-12-07)

Scope: developer, subdivider, multifamily, mobile_home, agent_investor. Audit was read-only. No tests were run. Every verdict below is checked against code or an in-repo record. Paths are relative to the repo root.

## Bar letters: what the repo actually defines
- (a) is the journey walk. Every walk calls itself "journey proof for bar (a)". Example: `docs/evidence/2026-12-01/agent-investor-journey-walk.md:5-8`.
- (b) is the decision desk. Examples: `docs/evidence/2026-12-01/mobile-home-journey-walk.md:8` ("(b) in particular needs the desk") and `developer-journey-walk.md:276` ("promised-bar (b) credit seam").
- (c) is the Pax tool family. Examples: `server/ai/commissionTools.ts:2` ("agent_investor criterion (c)") and `developer-journey-walk.md:259` ("bar-(c) finding").
- (d) is the stranger/onboarding proof. `docs/evidence/2026-12-03/buy-and-hold-journey-walk.md:366` says: "The gap sheet's (d) proof form (CJ-expansion: a stranger can start, work, and finish the vertical's core job in one org)". The sample-seed "first-run" findings are also filed under (d) (`mobile-home-journey-walk.md:228`).
- (e) is the support drill set (`docs/evidence/2026-11-24/land-support-drills.md:1`: "support drill set … bar item (e)").
- (f) is liability/paper. Examples: `tests/unit/subdividerCcrCopyCures.test.ts:2` ("Subdivider bar-(f) cure lane") and `docs/evidence/2026-12-01/hybrid-journey-walk.md:263` ("bar (f) probe").
- (g) is the scoped claim. `docs/evidence/2026-12-01/commercial-journey-walk.md:7` ("against the scoped claim (g)"); also `short-term-rental-journey-walk.md:7`.
- (h): no definition found. I searched docs/, tests/, shared/ and server/ for "bar (h)", "item (h)" and "(h) ". The only hits are the phrase "bars (b)–(h)". The gap sheets that define the letters are not in the repo; the walks cite `hidden_files/…`.

## The cross-cutting fact that changes (a) and (d) for all five
FD1 enforcement landed server-side on 2026-12-05/06 (commits `9fd05cb53` and `4d7f3a45a`). An org can no longer adopt a `registry_only` type it does not already have:
- The rule is in `server/services/businessTypeMaturityGuard.ts:13-40`.
- It is enforced at `server/routes-organization.ts:1053` (POST /api/onboarding/provision), `server/routes-onboarding.ts:92` and `:440`, and `server/routes-persona.ts:109`.
- `client/src/pages/onboarding-v2.tsx:157-163` never presents these types to a new signup.

All five walks began with `POST /api/onboarding/provision {businessType:<vertical>}` → 200 on a fresh org (for example `developer-journey-walk.md:76-77`). **That step now returns 422 on main.** Two consequences:
1. A stranger cannot be one of these verticals, so bar (d) cannot be proven while they stay registry_only. That is a founder decision, not a defect.
2. A re-walk has to run on the grandfathered walk orgs (157, 159, 160, 190, 193) or on another founder-approved fixture path.

---

## developer

| criterion | verdict | evidence | what's missing for MET | who can close it |
|---|---|---|---|---|
| V1 Public claim honest | MET | `shared/business-types.ts:602` maturity `registry_only`, which projects to "roadmap"/not sold (`:90-92`). Measured tier is `decided`: it is absent from the not-decided set at `tests/unit/verticalReadiness.test.ts:683-686`, and canaries at `:1256-1278` credit the developer pack. | none | n/a |
| V2 Bar (a) walk | PARTIAL | `docs/evidence/2026-12-01/developer-journey-walk.md:365-370`: GREEN on all 8 steps at 956ee305. Step 8 is dated-open until 2027-03-01 (`:251-259`). Pax leg NOT EXERCISED (`:261`). Not walked: the LOT→NOTE seller-financed sale and the browser render of `/permits` (`:343-354`). The walk predates both defect cures. | Re-walk Step 1 seed and Step 6 lock on the cured build; finish the outcome leg after 2027-03-01; walk LOT→NOTE. | staging walk (grandfathered org 159); calendar for Step 8 |
| V3 Walk defects cured | MET (code), not re-walked | **DEV-DEF-1** (lock credits subdivider): fixed. `server/routes-lot-pricing.ts:394,425-427` records `strategyPackId: "developer"`, with `:500` as the subdivider fallback. Tests: `tests/unit/lotPricingLockRoute.test.ts:141-163` and `lotPricingDecision.test.ts:140`. **DEV-DEF-2** (seed has no gated project): fixed. `server/services/onboarding/sampleSeeder.ts:964,2094`; test `tests/unit/sampleSeeder.test.ts:1582`. | Staging re-check of both, as each brief's cure shape asks (`developer-journey-walk.md:296-297,322-323`). | staging walk |
| V4 Bar (b) desk | MET | `server/routes-subdivision-decision.ts:161` and `server/routes-lot-pricing.ts:427` (literal `developer` pack). Pinned as deciding and gradeable at `verticalReadiness.test.ts:1269-1278`. Pack credit was DB-verified in the walk (snapshot 27, pack developer, `developer-journey-walk.md:71`); the lock split there is cured, per DEV-DEF-1. | Staging proof of the lock crediting `developer`. | staging walk |
| V5 Bar (c) Pax | PARTIAL | Three read-only tools: `server/ai/tools.ts:672-697`, dispatched at `:2739-2752`, exposed via `server/services/appIntents/index.ts:73` and `intentScopes.ts:172-174`, with support twins at `server/ai/supportAgent.ts:3396-3416`. Added 2026-12-05 (`a2a672dff`), after the walk, which found zero tools (`developer-journey-walk.md:261-272`). | No record-change tool (gate status, lot create/sale, plan) and no live exercise. | agent-buildable code + staging walk |
| V6 Bar (d) stranger | NOT MET | Blocked by the FD1 guard above. The walk itself filed DEV-DEF-2 as a (d) seam (`:299-301`) and noted there is no `developer` persona value (`:328-333`). | Founder lifts registry_only, then a fresh-org stranger walk. | founder action → staging walk |
| V7 (e) drills | NOT MET | none found. `tests/unit/*SupportDrills*` cover land, notes, buy-hold, tax and wholesale only. | Drill set + run. | agent-buildable + local/staging run |
| V7 (f) paper | PARTIAL (inherited) | Shares the subdivider surfaces, so S-F1 and S-F5 apply (see subdivider). No developer-specific paper record in the repo. | A developer paper pass record. | founder/legal review |
| V7 (g) scoped claim | PARTIAL | Stated in prose in the walk (`developer-journey-walk.md:41-47`: no construction, draws or lender draw admin). The ladder entry `shared/governance/evidenceLadder.ts:263` has no `scopedClaim`. | Put the claim into the ladder and registry. | agent-buildable |
| V7 (h) | UNKNOWN | undefined in the repo | definition | founder |

## subdivider

| criterion | verdict | evidence | what's missing for MET | who can close it |
|---|---|---|---|---|
| V1 | MET | `shared/business-types.ts:624` registry_only. Decided and gradeable: `verticalReadiness.test.ts:288-299`. | none | n/a |
| V2 Bar (a) | PARTIAL | `docs/evidence/2026-12-01/subdivider-journey-walk.md:241-260`: GREEN 11/11 at 956ee305. Not walked: the dated outcome leg (review 2027-03-01) and the LOT→NOTE sale (`:217-226`). Pax leg NOT EXERCISED (`:207-215`). | Outcome leg after 2027-03-01; LOT→NOTE walk. | calendar + staging walk (org 157) |
| V3 Defects | MET | **SD-DEF-1** (permits read 500): cured. `server/routes-permit-tracker.ts:243`, `tests/unit/permitChecklistReadRoute.test.ts:245`; re-proven fresh in the walk (`:138-139`). **SD-DEF-2** (lock not gradeable): cured and observed. Walk `:184-205`; `verticalReadiness.test.ts:288-299` (gradeable, `ungradeable` = []). The walk filed no new defects (`:228`). | none | n/a |
| V4 Bar (b) | MET | `server/routes-subdivision-decision.ts:176`, `server/routes-lot-pricing.ts:500`. Evidenced `decided` and gradeable, with engine credit from `routes-lot-pricing.ts` (`verticalReadiness.test.ts:296-299`). The ladder caveat is "gradeable, but coarse" (`evidenceLadder.ts:264-266`). | none (staging snapshot 24 cited scenario + review date, walk `:196-201`) | n/a |
| V5 Bar (c) | PARTIAL | Same three read tools as developer (`tools.ts:672-697`). Not exercised live, and no write tools. | Write tools + live exercise. | agent-buildable + staging walk |
| V6 Bar (d) | NOT MET | FD1 guard (above) | founder lift + stranger walk | founder action |
| V7 (e) | NOT MET | none found (searched tests/unit and docs/evidence for support drills) | drills | agent-buildable + run |
| V7 (f) | PARTIAL | S-F1 permit templates carry no platform figures (founder decision 2026-12-01): `tests/unit/permitTemplateFiguresRemoval.test.ts:5,26`, `server/routes-permit-tracker.ts:58,319,384`. S-F5 CC&R not-legal-advice copy and attorney stamps: `tests/unit/subdividerCcrCopyCures.test.ts:1-40`. The source record `paper-cures-subdivider-2026-11.md` is not in the repo, and no S-F2–S-F4 appear anywhere. | Show the full S-F list is closed. | founder/legal + agent-buildable |
| V7 (g) | NOT MET / UNKNOWN | No scoped-claim text in the walk, and no `scopedClaim` in the ladder (`evidenceLadder.ts:264`). | Written scoped claim | agent-buildable (founder to approve wording) |
| V7 (h) | UNKNOWN | undefined | definition | founder |

## multifamily

| criterion | verdict | evidence | what's missing for MET | who can close it |
|---|---|---|---|---|
| V1 | MET | `shared/business-types.ts:766` registry_only. Decided since 2026-12-01 (`verticalReadiness.test.ts:676-678`). | none | n/a |
| V2 Bar (a) | PARTIAL | `docs/evidence/2026-12-01/multifamily-journey-walk.md:350-376`: walkable legs GREEN. Leg 5 (desk) NOT WALKABLE (`:171-187`) and Leg 8 (outcome) NOT EXERCISABLE (`:233-241`) at 956ee305. The desk landed later (`cf73c6103`, 2026-12-02), but no re-walk is in the repo. | Re-walk Legs 5 and 8 on the build with the desk; outcome after the review date. | staging walk (org 160) + calendar |
| V3 Defects | MET (code), not re-walked | **MF-DEF-1** (NOI double-subtracts vacancy): fixed. `server/routes-rent-roll-import.ts:156-168` computes `NOI = GPR − vacancyAdj − opex`; test `tests/unit/rentRollNoiVacancy.test.ts:60`. **MF-DEF-2** (empty seed T-12): fixed. `sampleSeeder.ts:34,1751`; test `sampleSeeder.test.ts:1582`. **Residue:** the engine label still reads "Operated asset (NOI, cap rate, DSCR)" (`server/services/economics/engines/multifamilyNoi.ts:100`), which the walk flagged (`:283-293`). No client file renders engine labels (grep), but `GET /api/scenarios/engines` serves it. | Staging re-check; reword the DSCR label. | agent-buildable + staging |
| V4 Bar (b) | MET | `server/routes-multifamily-underwriting.ts:73` (pack `multifamily`), client `client/src/pages/multifamily/underwrite.tsx`. Decided per `verticalReadiness.test.ts:676-686`. | Staging proof (Leg 5) | staging walk |
| V5 Bar (c) | PARTIAL (near MET) | Rental family plus the MF decision read: `tools.ts:262-331`, with `get_rental_underwriting_decision` covering the multifamily pack (`:293-297`, `server/ai/buyHoldTools.ts:345-346`). A T-12/occupancy read `get_property_performance` exists (`tools.ts:304-305`). Exercised live with receipts (`multifamily-journey-walk.md:243-274`). | No operating-expense record tool (the T-12 build needs it). | agent-buildable |
| V6 Bar (d) | NOT MET | FD1 guard; MF-DEF-2 was the (d) finding, now cured in code | founder lift + stranger walk | founder action |
| V7 (e) | NOT MET | none found | drills | agent-buildable + run |
| V7 (f) | UNKNOWN | No multifamily paper record or MF-F items in the repo (grep `MF-F`). | Paper pass | founder/legal |
| V7 (g) | PARTIAL | `shared/governance/evidenceLadder.ts:281` scopedClaim "NOI-based underwriting only … no DSCR claim". The walk's sweep held it (`multifamily-journey-walk.md:276-293`). The DSCR engine label (above) contradicts it. | Remove DSCR from the label. | agent-buildable |
| V7 (h) | UNKNOWN | undefined | definition | founder |

## mobile_home

| criterion | verdict | evidence | what's missing for MET | who can close it |
|---|---|---|---|---|
| V1 | MET | `shared/business-types.ts:839` registry_only. Decided 2026-12-01 (`verticalReadiness.test.ts:677-680`). | none | n/a |
| V2 Bar (a) | PARTIAL | `docs/evidence/2026-12-01/mobile-home-journey-walk.md:460-503`: the record half is GREEN. Leg 11 (desk) NOT WALKABLE and Leg 13 (outcome) NOT EXERCISABLE (`:384-438`). Leg 6's receipt template was not installed at that build (`:103`, `:336-340`). No re-walk in the repo. | Re-walk Legs 11 and 13 (and 1 and 6) on the current build. | staging walk (org 190) + calendar |
| V3 Defects | MET (code), not re-walked | **MH-DEF-1** (no pads seeded): fixed, test `tests/unit/sampleSeeder.test.ts:1583`. **MH-DEF-2** (classified POH counted as unclassified): fixed. `shared/rental/lotRentSplit.ts:112-135` counts the mix by recorded ownership; test `tests/unit/lotRentSplit.test.ts:125`. The walk's non-defect item 4 is partly closed: the receipt template is now installed at provisioning (`server/services/onboarding.ts:625-680`, `05e64e85e`). The `rent_component` writer is still absent: only reads at `server/routes-rent-ledger.ts:2863-2882`, and no client writer. | `rent_component` writer (otherwise the split always refuses); staging re-check. | agent-buildable + staging |
| V4 Bar (b) | MET | `server/routes-mobile-home-underwriting.ts:92` (pack `mobile_home`), clients `client/src/pages/mobile-home/underwrite.tsx` and `client/src/components/rentals/units-panel.tsx`. Decided per the test. | Staging proof (Leg 11) | staging walk |
| V5 Bar (c) | PARTIAL | The generic rental tools work on pads (exercised: `mobile-home-journey-walk.md:401-430`). No pad/home/meter/split/billback tool exists (tool list in `tools.ts`). The decision read excludes `mobile_home`: its enum is `["buy_and_hold","multifamily"]` (`tools.ts:297`, `buyHoldTools.ts:345-346`). | MH decision read + pad/split/billback reads | agent-buildable |
| V6 Bar (d) | NOT MET | FD1 guard; MH-DEF-1 was (d) | founder lift + stranger walk | founder action |
| V7 (e) | NOT MET | none found | drills | agent-buildable + run |
| V7 (f) | UNKNOWN | The walk held operator-asserted chattel framing (`:285-300`, `:484-490`). No paper record or MH-F items in the repo. | Paper pass (chattel/title/DMV posture) | founder/legal |
| V7 (g) | PARTIAL | Scope statement in the walk (`:480-490`); no `scopedClaim` in `evidenceLadder.ts:287`. | Ladder/registry claim line | agent-buildable |
| V7 (h) | UNKNOWN | undefined | definition | founder |

## agent_investor

| criterion | verdict | evidence | what's missing for MET | who can close it |
|---|---|---|---|---|
| V1 | MET | `shared/business-types.ts:894` registry_only. Measured `underwritten`, which is below core and not sold (`verticalReadiness.test.ts:469-474,683-690`). The ladder says "surfaced" (`evidenceLadder.ts:288`), which is consistent: the ladder has no middle rung. | none | n/a |
| V2 Bar (a) | PARTIAL | `docs/evidence/2026-12-01/agent-investor-journey-walk.md:546-565`: GREEN on walkable legs. Leg 8 Pax PARTIAL (`:400`). Leg 9 dated 2027-03-01 (`:437-442`). Leg 6 is green only via the PUT path (`:275`). | Re-walk Legs 6 and 8 on the cured build; outcome after the review date. | staging walk (org 193) + calendar |
| V3 Defects | MET (code), not re-walked | **AI-DEF-1** (stage close records no commission): fixed. `server/routes-deals.ts:85,2677-2681` (PATCH stage) and `:2977` (advance-stage); test `tests/unit/dealStageCloseCommission.test.ts:123`. **AI-DEF-2** (stale scope note): fixed. `client/src/pages/finance-commissions.tsx:20-32` now says the setup is API-only; test `agentInvestorCommissionScope.test.tsx:12,363`. **AI-DEF-3** (Pax says acceptedAmount is not tracked): fixed. `server/ai/tools.ts:3189`; tests `paxGetDealsAcceptedAmount.test.ts:109` and `paxCommissionSummary.test.ts`. | Staging re-walk | staging walk |
| V4 Bar (b) | NOT MET (underwritten) | The own-book desk is server-side only. It is mounted at `server/routes.ts:1509` with route `server/routes-agent-own-book-decision.ts:89` (pack `agent_investor`). It has no client caller: the grep for `own-book/decide` in client/ is empty. Pinned at `verticalReadiness.test.ts:459-474`. The walk's decision 36 used the generic `POST /api/decisions` (`agent-investor-journey-walk.md:388-395`), which is not credited. | Client wiring of the desk (then update both pins). | agent-buildable code |
| V5 Bar (c) | PARTIAL | `get_commission_summary` (`tools.ts:384-390`, dispatch `:2550`, `intentScopes.ts:139`; added 2026-12-04 `7d70007b2`), `get_deals` with acceptedAmount, and `search_mls_listings`/`get_mls_comps` (`tools.ts:1377-1393`). No own-book desk read, agency-disclosure read or CMA-on-deal tool. The new tool has not been exercised live. | Desk/disclosure reads + live exercise | agent-buildable + staging |
| V6 Bar (d) | NOT MET | FD1 guard. Also, commission rates, split, assignment, book-tagging and forecast can be set **only via the API, with no screen** (`client/src/pages/finance-commissions.tsx:24-27`), so a stranger cannot configure the wedge in-product. Sample seed has no assignment or book tag (walk `:191-203`). | Commission setup UI; founder lift; stranger walk | agent-buildable + founder action |
| V7 (e) | NOT MET | No drills. The walk names a candidate drill, "my commission didn't record" (`:482-483`). | drills | agent-buildable + run |
| V7 (f) | PARTIAL | AI-F1 "estimate, not an appraisal" fence: `client/src/components/deals/CmaPanel.tsx:151`, `tests/unit/cmaPanel.test.tsx:75-104`. The walk's disclosure-refusal posture passed (`:413-421`). Pax offered to "draft disclosure language" and was noted for the paper pass (`:418-421`). | Full paper pass | founder/legal |
| V7 (g) | PARTIAL | "Scoped posture (binding)" in the walk (`:9-12`); no ladder `scopedClaim` (`evidenceLadder.ts:288`). | Claim line in ladder/registry | agent-buildable |
| V7 (h) | UNKNOWN | undefined | definition | founder |

---

## Summary: vertical × criteria

| vertical | V1 claim | V2 (a) walk | V3 defects | V4 (b) desk | V5 (c) Pax | V6 (d) stranger | (e) | (f) | (g) | (h) |
|---|---|---|---|---|---|---|---|---|---|---|
| developer | MET | PARTIAL | MET (code; not re-walked) | MET | PARTIAL | NOT MET | NOT MET | PARTIAL | PARTIAL | UNKNOWN |
| subdivider | MET | PARTIAL | MET | MET | PARTIAL | NOT MET | NOT MET | PARTIAL | NOT MET/UNKNOWN | UNKNOWN |
| multifamily | MET | PARTIAL | MET (code; DSCR-label residue) | MET | PARTIAL | NOT MET | NOT MET | UNKNOWN | PARTIAL | UNKNOWN |
| mobile_home | MET | PARTIAL | MET (code; not re-walked) | MET | PARTIAL | NOT MET | NOT MET | UNKNOWN | PARTIAL | UNKNOWN |
| agent_investor | MET | PARTIAL | MET (code; not re-walked) | NOT MET | PARTIAL | NOT MET | NOT MET | PARTIAL | PARTIAL | UNKNOWN |

Defect ledger: 11 named defects across the five walks (DEV-DEF-1/2, SD-DEF-1/2, MF-DEF-1/2, MH-DEF-1/2, AI-DEF-1/2/3). All 11 are fixed in code with a regression test. Only SD-DEF-1 and SD-DEF-2 have been re-proven on staging.


---

<!-- auditor report: platform -->

## Appendix — AcreOS readiness scorecard: PLATFORM half

Audited read-only at main `26ebdac41` (2026-12-07). Checkout: `/tmp/claude-0/s/131952826852/scratchpad/wt-score`.
Method: repo files (grep/sed/git), plus read-only `gh api` GETs against Actions runs. No tests, DB, Fly, or secrets were touched.
Verdicts: MET / PARTIAL / NOT MET / UNKNOWN. "Closer" means who can close the gap: **code** (agent-buildable), **staging** (staging proof), **founder** (founder action), **vendor** (external party).

All 14 workflow runs for `26ebdac41` were green, including Security Scanning, E2E Mobile, the Stripe smokes and the Clerk smoke (`gh api actions/runs?head_sha=26ebdac41`).

---

## P1. G0 / H0 exit conditions: `docs/company/roadmap-2026-10.md:140-145`

> "**Exit:** the wedge E2E (signup → list → Lob test-mode mail → SMS reply → offer) is blocking in CI · 30 clean days of probes · module-state risk fixed or pinned · DNC live, fail-closed · COGS ceilings tier-proportional · acting switches off and the §4 schedule ratified (F7) · Phase-0 items 0.1–0.9 green · restore drill passed and recorded · three partners each complete a loop with median time-to-first-mail ≤ 30 min and no founder help · §B's G0 column met."

| # | Criterion | Verdict | Evidence | Missing for MET | Closer |
|---|---|---|---|---|---|
| 1.1 | Wedge E2E blocking in CI | **PARTIAL** | `tests/e2e-mobile/wedge-journey.spec.ts:1-34` runs Today → SMS campaign send (Twilio *simulated*) → signed inbound SMS webhook → offer. It runs in `.github/workflows/e2e-mobile.yml` on PRs and main pushes, and was green on 26ebdac41. `ci.yml:138-150` says the credentialed desktop E2E is deliberately NOT in CI. `deploy.yml:156` deploy `needs: [test, ci, security]` and does not need e2e-mobile. Branch protection was unreadable (`gh api .../branches/main/protection` returned 403), and rulesets are `[]`. | The spec has no signup leg, no list leg and no Lob test-mode mail leg, and uses test-auth rather than Clerk. It is not a deploy-gate dependency, and nothing shows it is a required check. | code (+ K1 creds already present for the staging smoke) |
| 1.2 | 30 clean days of probes | **NOT MET** | `.github/workflows/uptime-probe.yml:7-10` says it is DORMANT until the `UPTIME_PROBE_URL`/`TOKEN` secrets exist. The latest run log (2026-12-07T09:44) prints "UPTIME_PROBE_URL / UPTIME_PROBE_TOKEN not set — probe dormant. Skipping." Separately, the `*/5` cron actually fired only 1–3 times a day over the last 12 days, so even an armed probe would give a thin sample. | K4 secrets, then 30 days of samples. The sampling cadence also needs an answer: the worker heartbeat, or an external monitor. | founder (K4) |
| 1.3 | DNC live and fail-closed | **NOT MET** | `server/services/compliance/dncScrub.ts:13-19`: with `DNC_SCRUB_PROVIDER` unset the seam is inert and the gate allows everything. It fails closed only once a provider is selected (`:28`, `:164`, `:349-356`). No doc records the provider or Searchbug key as provisioned. The only mention is the readiness plan's "Allows everything" (`public-readiness-plan-2026-09-29.md:63`). A mitigation exists: the cold-text written-consent gate (`tcpaGateForSms`, CLAUDE.md DO-NOT-DO). | K6: provider and key set on prod/staging, plus a recorded scrub of a known-DNC number. | founder (K6) + vendor |
| 1.4 | Restore drill passed and recorded | **NOT MET** | `docs/runbooks/dr-drill-history.md` says "(no drills recorded yet)". `docs/testing/verification-plans/06-backup-restore-drill.md:144` run log is empty. `next-moves.md:60` (2026-12-06): `DB_BACKUP_S3_BUCKET` and the AWS creds are still the founder's, and "both jobs are config-dormant". The verifier code is now exact-manifest (`server/jobs/backupManifest.ts`, PR #1119). | K3 bucket and keys, one real `backupRestoreVerify` pass, and an entry in the drill history. | founder (K3) + staging |
| 1.5 | 3 partners each complete a loop; median TTFM ≤ 30 min; no founder help | **NOT MET** | No partner evidence in docs/company, docs/evidence or next-moves ("design partner" appears only in plan docs). `customers.md` was last updated 2026-05-29. `roadmap-2026-10.md:15-18` says live counts are unknown. Journey walks in `docs/evidence/2026-11-*`/`12-*` are agent walks on staging, not partners. | K16 partners, witnessed loops and TTFM measurements. | founder (K16) |
| 1.6 | §B debt column met ("G0 column"; §B has none, so the H0-exit column is scored, `roadmap-2026-10.md:89-111`) | **NOT MET** | See the §B sub-table below: 9 measures met and 14 not. Several have regressed since 2026-09-30: LOC 855,971 → **998,224**, table-count 727 → **770**, largest file 5,807 → **7,654** (`server/ai/supportAgent.ts`), registry OPEN P2 18 → **24**. | Down-only work on the NOT-MET rows. Note that table drops need F2 (approved 2026-12-07 as guarded drops, "Not started", `next-moves.md:10`). | code (+ founder F2 for tables) |
| 1.7 | (other exit items) module-state pinned · COGS tier-proportional · acting switches off + F7 ratified · Phase-0 0.1–0.9 green | **UNKNOWN / NOT MET** | F7 has no ratification record outside `roadmap-2026-10.md`/`mature-machine.md`. Phase-0 is NOT MET because 0.1 (secrets), 0.2 (drill), 0.8 (legal) and 0.9 (deliverability) are open (`public-readiness-plan-2026-09-29.md:147-157`). Module-state and COGS were not audited in the time-box. | Founder F7; the Phase-0 owner items. | founder |

### §B "H0 exit" column vs current ratchet baselines (`roadmap-2026-10.md:91-111`)

| Measure | H0 exit | Current (source) | Verdict |
|---|---|---|---|
| Production LOC (canonical rule, `scripts/measure-loc.mjs:7-8`) | 845K | **998,224** (recomputed with the same rule) | NOT MET (regressed) |
| table-count | 710 | **770** (`scripts/ratchets/table-count.json`) | NOT MET (regressed) |
| schema-monolith-tables | 361 | 357 | MET |
| run-scheduled-jobs-linecount | 5,000 | 4,880 | MET |
| storage-linecount | 1,400 | 1,329 | MET |
| as-any / colon-any | 1,000 / 2,500 | 1,033 / 2,566 | NOT MET |
| res-status-raw | 280 | 328 | NOT MET |
| self-fallback | 110 | 133 | NOT MET |
| empty-on-failure / console-in-server | 0 / 0 | 0 / 0 | MET |
| tests-typecheck / TODO(tsc) | 130 / 80 | 148 / ~89 (grep count) | NOT MET |
| openai-bypass / ghost-fields / sql-raw | 65 / 45 / 32 | 5 / 53 / 31 | PARTIAL (ghost-fields over) |
| reachability unreached / internal-only | 360 / 1,150 | 388 / 1,206 | NOT MET |
| tablesNoWriter / NoReader / moduleOrphans | 50 / 58 / 0 | 52 / 57 / 32 | NOT MET |
| org-scoped writes / OMISSION_BASELINE / org-fetch sets | ≤150 / 95 / 330 | **150** / 17 / 252 (97+16+100+39) | MET |
| FOUNDER_ROUTE_BASELINE | ≤70 | 81 (`tests/unit/founderFourDoors.test.ts:24`) | NOT MET (unchanged) |
| Registry OPEN P1 / P2 | 0 / ≤9 | 0 / 24 | NOT MET |
| Largest non-schema file | 5,807 | 7,654 (`server/ai/supportAgent.ts`) | NOT MET (regressed) |
| inline-provenance files | 50 | not extracted (no `baseline` key in json) | UNKNOWN |

---

## P2. "Ready for the general public": `docs/company/public-readiness-plan-2026-09-29.md`

§1 (lines 35-43): "(1) A stranger can go from signup to a mailed, compliant offer on a real, sourced parcel list in their county inside one session, with no founder help … (2) The operation survives that stranger. Backups restore, the deploy gate blocks bad code, cold outreach can't reach a DNC number, their money never touches AcreOS's balance …"

| # | Criterion | Verdict | Evidence | Missing for MET | Closer |
|---|---|---|---|---|---|
| 2.1 | Stranger: signup → mailed compliant offer on a sourced list, one session | **NOT MET** | `server/services/landData/listBuilder.ts:1-30`: "REAL BUT GATED. It serves no geography today … `sources` is empty; no import leg". `next-moves.md:600` (2026-11-03): no list-pull path, and `countyAssessorIngestJob` has no caller. `next-moves.md:11` (2026-12-07): wiring `countyAssessorIngest` was dispatched, not landed. No real Lob piece yet: the Tax walk ran in simulation "under the founder's zero-real-mail rule" (`founder-decisions-2026-11-12-launch-scope.md` §2026-11-19). | A sourced list (K10 licence, or a cleared first-party county), a live mail leg (K7), and an unwitnessed stranger run. | code + founder (K7, K10) + vendor (counsel Q-12.3) |
| 2.2 | Backups restore | **NOT MET** | Same as 1.4. | K3 plus the drill. | founder + staging |
| 2.3 | Deploy gate blocks bad code (deploy.yml waits on ci.yml + security.yml) | **MET (code)** | `.github/workflows/deploy.yml:125-156`: `ci` `uses: ./.github/workflows/ci.yml`, `security` `uses: ./.github/workflows/security.yml`, and deploy `needs: [test, ci, security]`. `ci.yml:10` and `security.yml:14` declare `workflow_call`. Pinned by `tests/unit/deployGateRequiresCiAndSecurity.test.ts`. Observed blocking: DEFECT-0284 (`defect-registry.md:6759-6765`), the first main deploy blocked by Security on 2026-10-04 (run 37165463413). The `migrate --dry-run` (0.3) is present at `deploy.yml:82`. | None for the gate itself. Caveat: deploy is `workflow_dispatch` only (`deploy.yml:3-8`) and has not been dispatched since (see P6). | n/a |
| 2.4 | Cold outreach can't reach a DNC number | **NOT MET** (texts mitigated) | Same as 1.3. | K6. | founder + vendor |
| 2.5 | Money never touches AcreOS's balance | **MET (code)** | `server/services/customerMoneyRouting.ts` and `tests/unit/moneyCustodyHardStop.test.ts` exist. The Stripe Land and B&H smokes on staging (latest runs 47870004395 / 47870004518) pay through the org's own Connect account, and every step succeeded, including "Verify posting". | Live-mode proof waits on a real customer. | n/a |
| 2.6 | Tenancy | **PARTIAL** | App-level writes ratchet at 150 (H0 target). **No Postgres RLS**: no `ROW LEVEL SECURITY` anywhere in `*.sql`, `shared/`, `server/` or `scripts/`. See P5. | RLS (a G1 item, W11.6), and closing the gate's fake-predicate hole. | code + vendor (K19 pentest) |

### §2 table rows (lines 51-68) re-scored now

| Row | Sept-29 state | Now | Verdict | Evidence |
|---|---|---|---|---|
| Sourcing a parcel list | "The break" | Builder service and routes exist (`server/routes-land-data.ts:193-230`) but serve no geography. Public "10 minutes" and list-pull claims were removed (`next-moves.md:596-604`). CSV import is the path. | NOT MET | listBuilder.ts:1-30 |
| Closing docs storage (0143/0046) | No storage | Code FIXED. Both are "dormant until the bucket and credentials are provisioned" (`defect-registry.md:494-496`, `:3784-3786`). | PARTIAL (founder K3) | as cited |
| Backups | Dormant | Still dormant (`next-moves.md:60`) | NOT MET | |
| DNC scrub | Allows everything | Unchanged in code. No provisioning record. | NOT MET | dncScrub.ts:13-19 |
| Deploy gate | Not wired to ci/security | Wired | MET | deploy.yml:156 |
| Tenancy (RLS?) | App-level, no RLS, 250 unscoped writes | 150 unscoped writes, still no RLS | PARTIAL | `tests/unit/orgScopedWrites.baseline.json` sums to 150 |
| Scale ceiling | ~48 reads capped at 5,000 (0171) | DEFECT-0171 still OPEN | NOT MET | `defect-registry.md:4708-4710` |
| Legal entity | Sole prop | Unchanged: LLC 🟡 gated, EIN ⬜, agent 🟦, counsel 🟦 | NOT MET | `docs/legal/launch-readiness-checklist.md:30-33, 76` |
| Public claims | 10-min claim unsupported | Removed and gated (`landingClaimsNoListPulling`, `next-moves.md:607-609`) | MET | as cited |

---

## P3. Founder owner actions K1–K20: `roadmap-2026-10.md:49-68`

These are **founder actions, not agent work.** K items are not tracked anywhere after the roadmap, so status was inferred from topic searches across next-moves, founder-decisions-*, docs/evidence and Actions logs.

| K | Action (roadmap line) | Status | Evidence |
|---|---|---|---|
| K1 | Clerk test creds (:50) | **Done for staging smoke** | `clerk-signin-smoke.yml` step "Require Clerk smoke secrets (fail visibly if absent)" passed (run on 26ebdac41). The credentialed desktop suite is still not in CI (`ci.yml:138-150`). |
| K2 | FLY_STAGING_APP / CI Postgres (:50) | **Done (inferred)** | "Deploy to Staging" is green on every main push, and the post-deploy smokes resolve the staging URL. |
| K3 | S3 bucket + keys (:56) | **Open** | `next-moves.md:60` (2026-12-06) |
| K4 | SENTRY_DSN, LOG_DRAIN_URL, UPTIME_PROBE_*, paging (:49) | **Open (uptime proven dormant)** | uptime-probe run log 2026-12-07. Sentry and log drain: no record (UNKNOWN). Paging code exists (`web-push`, `next-moves.md:272`), but no delivered-push proof was found. |
| K5 | REDIS_URL (:64-65) | **UNKNOWN** | No record outside plan docs. |
| K6 | DNC_SCRUB_PROVIDER + Searchbug (:51) | **Open** | No provisioning record. |
| K7 | Lob live key + webhook secret, first witnessed piece (:53) | **Open** | No witnessed piece. Walks ran in simulation (`founder-decisions-2026-11-12-launch-scope.md` §11-19 note). `next-moves.md:1636` is waiting on Lob prices. |
| K8 | SES + SPF/DKIM/DMARC proof (:57) | **Open** | `verification-plans/07-email-deliverability.md` run log is empty. `ses-dkim-fix.yml`'s last runs (2026-07-04) failed. |
| K9 | Live STRIPE_PRICE_* (:58) | **UNKNOWN / likely open** | `next-moves.md:1613-1614`: "repricing needs new Stripe prices and updated Fly secrets before checkout charges the new amounts". No later record. |
| K10 | Regrid licence (:54) | **Open** | No licence record. First-party ingest is the "Regrid exit ramp" (`next-moves.md:617`). listBuilder.ts:28-29 says the Regrid licence does not allow keeping records. |
| K11 | LLC/EIN/agent + counsel on Terms/Privacy/DPA (:57) | **Open** | `docs/legal/launch-readiness-checklist.md:30-33, 76` |
| K12 | Counsel read on servicing-text DNC scope (:52) | **Open / UNKNOWN** | No ruling found. Several counsel questions are still open (`next-moves.md:1697-1708`). |
| K13 | Tax reviewer, 1099-INT (:59) | **Open** | `next-moves.md:442` and `founder-decisions-2026-11-05-nec.md:10` still wait on K13. |
| K14 | DocuSign sandbox (:59) | **Open** | Mentioned only in the roadmap. |
| K15 | Real Outlook/Gmail (:59) | **Open / UNKNOWN** | No proof record. |
| K16 | 3–5 design partners (:55) | **Open** | No record (see 1.5). |
| K17 | DISABLE_BACKGROUND_JOBS=1 on `app` (:64) | **UNKNOWN** | No record after the plan docs. |
| K18 | Run `scripts/data/*` with `--apply` (:65-67) | **UNKNOWN / likely open** | No apply record. |
| K19 | Pentest (:59) | **Open** | Only in plan docs. Plan 09 (IDOR/SSRF) is also unrun. |
| K20 | Witnessed $5/day Meta ad (:58) | **Open** | No record. |
| (new) | OpenRouter staging AI key | **Done 2026-12-07** | `next-moves.md:11` (not a K item) |

Tally: done 2 (K1 partial-scope, K2), open 12, unknown or likely open 6.

---

## P4. Operational proof

`docs/testing/verification-plans/README.md:25-36`: every plan is "Not yet run", and every run log is empty (checked 01–10).

| Proof | Verdict | Evidence | Missing | Closer |
|---|---|---|---|---|
| Restore drill | **NOT MET** | Same as 1.4 | K3 plus the drill | founder + staging |
| k6 / load at 10× the 25-customer load (`roadmap-2026-10.md:182-183`) | **NOT MET** | `tests/load/k6-*.js` exist. Plan 05 run log is empty (`05-scale-load.md:139-141`), and its tier targets are "[TARGET — founder to confirm]". `next-moves.md:868` says the k6 rerun was not done. | Founder-confirmed tiers, then a staging run | founder (targets) + staging |
| 7-day step-away drill (`roadmap-2026-10.md:185`, `mature-machine.md:304-306`) | **NOT MET** | Only simulated founder-year runs exist (`roadmap-2026-10.md:410-447`, explicitly an "unsourced assumption"). No real drill record. | A real drill | founder |
| Deploy-gate negative dispatch | **PARTIAL** | An organic block on 2026-10-04 (DEFECT-0284, run 37165463413). No deliberate red-SHA dispatch under the current dispatch-only mode, and `deploy.yml` has had 0 `workflow_dispatch` runs ever (`gh api …/deploy.yml/runs?event=workflow_dispatch` → total 0). | One deliberate dispatch of a known-red SHA, recorded | founder (dispatch rights) |
| Real Safari on iPhone | **NOT MET** | Plan 01 run log is empty. Only Playwright WebKit emulation (`playwright.mobile.config.ts:52-60`; `next-moves.md:454`: red on 6 WebKit projects, then patched). | A real device run | founder |
| Stripe test mode E2E | **PARTIAL** | Part B (customer money on the customer's rail) is proven repeatedly on staging: the Land and B&H smokes, all steps green on the latest runs. Part A (AcreOS subscription checkout → cancel, `03-stripe-test-mode.md:63-112`) has no run log. The plan README is stale against the smokes. | A Part A run | staging |
| Twilio / SES / Lob sandbox proof | **NOT MET** | Plan 04 run log is empty. Twilio is simulated in the wedge spec. Staging's shared Lob test key returns undeliverable for every address (T-DEF-1, `founder-decisions-2026-11-12-launch-scope.md`). The SES suppression real-DB test "has not been run" (`next-moves.md:242`). | Sandbox runs with receipts | staging + founder (keys) |

---

## P5. Tenancy

| Item | Verdict | Evidence |
|---|---|---|
| Org-scoped-writes baseline vs H0 target ≤150 | **MET (=150)** | `tests/unit/orgScopedWrites.baseline.json` values sum to exactly **150**. Target from `roadmap-2026-10.md:108, 114-115` (readiness plan §6: `public-readiness-plan-2026-09-29.md:283`). Path: 250 → 224 → 150 (`next-moves.md:18`, `:41`). |
| OMISSION_BASELINE ≤95 | MET (17) | `tests/unit/tenantKeyIsNeverOmitted.test.ts:107` |
| org-fetch sets ≤330 | MET (~252) | `scripts/check-org-scoped-fetch.mjs:127,312,451,584`: 97+16+100+39, by literal count |
| Postgres RLS | **NOT MET** (G1 item) | None in the repo |
| Plan 09 POST-IDOR/SSRF sweep | NOT MET | `09-post-idor-ssrf.md:146` run log is empty |

**Remaining known cross-tenant risks named in next-moves.md:**
1. **The gate credits a fake predicate** (`next-moves.md:28`). The ratchet looks for an org *token*, not an `eq(<table>.organizationId, …)` predicate. An org inside `.set({…})` passes, and `` sql`${org} = ${org}` `` stays green. "Guards against a dropped predicate but not against a fake one."
2. **Cross-call blindness** (`next-moves.md:22`): "The ratchet does not follow a parameter across a call." Eight self-referential scopes were reverted to baseline (pause_campaign, gradeAutoResolvedTicket, onboardingAutonomy ×3, verifyQueue.recordVerifyOutcome, campaignOptimizer).
3. **Nullable-org tables**, left unscoped (`next-moves.md:30`): decisions inbox, api jobs/keys, ACH mandates, export/import/1099 jobs, dead letters, webhook subscriptions, DSAR, deal rooms, and more.
4. **Webhooks with a provider-id org**: Lob, public QR, inbound SMS. Self-sourced `inboundEmailService` is at baseline 1 (`:24`, `:32`).
5. **No org in hand** (`:33`): browserAutomation.updateJobStatus, the undoRegistry campaign resume, coverageLedger fan-out, the verifyQueue enqueue stamp, and marketWatchlist (its store interface is id-only).
6. **Older and still open**: "137 by-id routes the isolation sweep cannot probe yet" (`next-moves.md:1628-1629`). Separately, the Pax tool dispatch has no role ladder (`next-moves.md:~44`, an authz rather than tenancy gap).

---

## P6. Production

| Item | Verdict | Evidence |
|---|---|---|
| Last recorded production deploy | **2026-10-16, SHA `86c08921f`** | Last successful `deploy.yml` run (#1117, push event). The 2026-10-17 push runs #1146–#1149 all failed. The push trigger was then removed (`deploy.yml:3-8`), and **0 `workflow_dispatch` runs ever**. Only `deploy.yml` and `staging.yml` contain `flyctl deploy`. The last recorded prod read is `roadmap-2026-10.md:470-472`: the public app reported base `b852ce34`, health **degraded**, on 2026-10-13. |
| Does production lag staging? | **YES, about 7.5 weeks** | Staging deploys every main push (green on 26ebdac41, 2026-12-07). Production has had no Actions deploy since 10-16, and `next-moves.md:1611-1612` says "Merging to `main` does not change production." Unless the founder deployed outside Actions (no record found), prod lacks every fix since mid-October. That includes the **2026-10-30 prod sign-in outage fix** (`next-moves.md:964-982`: "prod deploy is a separate founder dispatch") and the Clerk FAPI origin fix (`:810-816`). |
| `docs/audits/launch-deploy-log.md` | **Stale** | It records only the 2026-04-18 deploy of `9bca216` (lines 3-4). |

Verdict for "production is current and healthy": **NOT MET / UNKNOWN**. A founder dispatch is needed; agents lack Actions write access (`next-moves.md` G5 entry).

---

## P7. Defect registry: `docs/audits/defect-registry.md`

The summary block (lines 6880-6887) claims OPEN 0/0/24, FIXED 14/134/117, DEFERRED 0/2/0, total 291.

Recounted from the 292 `### DEFECT-` entries (Status/Severity lines, PARTIAL counted OPEN, as the registry does):

| Status | P0 | P1 | P2 | Total |
|---|---|---|---|---|
| OPEN (incl. 7 PARTIAL) | 0 | 0 | **24** | 24 |
| FIXED | 14 | **135** | 117 | 266 |
| DEFERRED | 0 | 2 (0027, 0067) | 0 | 2 |
| Total | 14 | 137 | 141 | **292** |

- **Open counts match** the summary block: P0 0, P1 0, P2 24.
- **The FIXED P1 count drifted by one** (135 vs 134), and the total is 292 vs 291.
- OPEN P2 entries: 0048, 0050 (partial), 0052, 0127, 0150, 0169 (partial), 0171, 0185, 0202, 0225, 0235, 0243, 0244, 0258, 0265, 0273, 0276 (partial), 0277, 0281, 0285–0288 (partial), 0292.
- **The registry is stale.** The highest entry is DEFECT-0292 (mid-October), and 0294 is referenced but has no entry. The many November–December defects in next-moves (e.g. the self-sourced tenancy scopes, the scheduled-task role bypass) were never registered, so "OPEN P1 = 0" covers only defects filed up to mid-October.
- Against §B: OPEN P2 24 vs the H0 target ≤9 is **NOT MET**.

---

## Summary

The 2 MET rows are excluded from the closer split; the 1 UNKNOWN row has no single closer.

| Verdict | Count | Closer: code | Closer: staging | Closer: founder | Closer: vendor |
|---|---|---|---|---|---|
| MET | 2 (deploy gate · money custody), plus 2 sub-items (writes ≤150, public claims) | – | – | – | – |
| PARTIAL | 6 (wedge E2E · tenancy/RLS · docs storage · deploy-gate negative drill · Stripe E2E · §B mixed rows) | 3 | 1 | 2 | – |
| NOT MET | 17 (probes · DNC ×2 · restore ×3 · partners · §B column · stranger loop · scale ceiling · legal · k6 · step-away · Safari · sandboxes · Phase-0 · prod currency) | 3 (§B debt, scale 0171, list-builder half of the stranger loop) | 3 (k6, sandboxes, restore verify) | 11 | 3 also need a vendor: DNC, legal counsel, Regrid/list rights |
| UNKNOWN | 1 (module-state / COGS / F7) | | | | |

**Owner actions (P3):** 2 done (K1 staging-smoke scope, K2), 12 open, 6 unknown or likely open.

**Bottom line.** G0/H0 is **not met**. The only exit condition that is fully met is the engineering-side gate wiring, plus the tenancy writes target, which landed exactly at 150 today. Every other condition is blocked first on founder actions (K3, K4, K6, K7, K11, K16, a prod dispatch). Engineering debt floors have mostly **regressed** since the roadmap baseline (LOC +142K, tables +43, the largest file +1,847 lines, OPEN P2 +6), although the stop rule held non-land waves to net LOC ≤ 0. The 2026-10-20 scoped lift for the land vertical explains only part of the growth (`roadmap-2026-10.md:31-37`).
