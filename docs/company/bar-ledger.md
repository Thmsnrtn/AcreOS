# AcreOS Promised-Bar Ledger

The 136-item promised-bar ledger: 120 vertical items (15 verticals × the eight bar items (a)–(h)) plus 16 platform items (P-1…P-16).

- **Source:** `promised-scorecard-2026-11.md`, all addenda applied through **Entry 47 (2026-12-04)**, the latest re-score.
- **Bar text:** `promised-bar-2026-11.md` — (a) Journey proof, in-repo · (b) Code evidence at DECIDED (gradeable) · (c) Pax wiring · (d) Onboarding + first-run · (e) Support drills · (f) Liability / paper pass · (g) Claims · (h) Landing graduation eligibility.
- **Nature of this file:** a transcription of the scorecard into a per-item ledger, **not a re-score**. No item's status was re-judged in producing it.
- **Machine-readable twin:** `docs/company/bar-ledger.json` (one record per item).

> **Scope amendment — 2026-12-08 (founder ruling, Tom, main chat).** Launch scope is the **core five verticals**
> (Note investor, Tax lien / deed, Wholesale, Buy-and-Hold, Land) **plus the platform**, at the promised bar.
> The other ten verticals stay `registry_only` and their items are **PARKED, not deleted** (see the Parked section
> below): each parked vertical goes live as its own "now available" release once it clears the bar. This ruling
> **supersedes the 2026-12-04 no-split ruling for launch-tier purposes**; the quality bar itself — what each item
> must prove — is unchanged. No item's status was re-judged or changed by this amendment; only queue placement moved.

> **Correction — 2026-12-08 (desk reconciliation, coord issue #1043).** One item's status IS re-judged here, on
> evidence read first-hand: `residential_wholesaler` (e) Support drills moves **PROVEN → BUILT-UNPROVEN**.
> Drills 1/2 PASS and drill 3 PASS (WS-DEF-1 cure, PR #857) in the drill record and its cure addendum, and
> drill 1's payout leg was retracted by founder ruling — but drill 4 stands PARTIAL: its dashboard-average leg
> was never proven or retracted. The founder defined that leg as fee-per-close on 2026-12-08 and PR #1240
> builds it; until #1240 lands with its audit the leg is built-but-unproven, so the item is. It returns to
> PROVEN on that landing. Counts move by one: launch queue 56 = **21/18/10/7**; full program 136 = **39/31/49/17**.

> **Correction — 2026-12-09 (desk grading, coord issue #1043).** Three items' statuses ARE re-judged here, on
> evidence read first-hand: `residential_wholesaler` (f), `buy_and_hold` (f) and `land_flipper` (f) each move
> **OWED → BUILT-UNPROVEN**. The bar-(f) evidence records on main
> (`docs/evidence/2026-12-08/bar-f/bar-f-summary.md` and the three per-vertical files, read at `55b5a9c1c`) name each
> vertical's regulated edges and find the TOOL rails met in code; the code cures the summary claims landed with that
> change were verified on main — **L-G1** (the land-contract generator refuses wherever the disclosure registry names
> a contract-for-deed requirement), **W-G4** (both template writers, single and package, plus the plain-text generator,
> add the standing document legend), **B-G2** (the lease packet ends with the legend) and **W-G2** (the blast warning
> says when a state's rule is preliminary) — in `tests/unit/acreosDocumentsCarryLegend.test.ts` and
> `tests/unit/blastComplianceAck.test.tsx` and the code they drive. That is substantial built evidence, but the bar's
> proof form is not met: the HIGH founder-first gaps remain open — **W-G1** and **X-G1** for Wholesale, **B-G1**,
> **B-G3** and **X-G1** for Buy-and-Hold, **X-G1** for Land, plus each vertical's Terms rider — so PROVEN is barred
> while they stand. This follows the `note_investor` (f) BUILT-UNPROVEN precedent. Counts move by three: launch
> queue 56 = **21/21/7/7**; full program 136 = **39/34/46/17**; parked unchanged.

> **Re-grade — 2026-12-11 (desk, coord issue #1043, against main `169e8eaa7`).** Two items' statuses ARE
> re-judged here, each on evidence read first-hand (full record: the desk's re-grade record of 2026-12-11):
> `residential_wholesaler` (e) Support drills moves **BUILT-UNPROVEN → PROVEN** — the return condition stated
> in the 2026-12-08 correction above is discharged: PR #1240 landed 2026-12-10 with its audit (landed delta =
> exactly the audited 5 files; merge-commit check-runs 35 success / 1 skipped / 0 failures). And `P-1`
> Journey-proof harness moves **BUILT-UNPROVEN → PROVEN** — its last proof-form gap (notes + tax harness
> tests for the CI realdb rehearsal) was built in PR #1284, audited MERGEABLE WITH NOTES with zero defects,
> and landed at its audited head. Counts move by two: launch queue 56 = **23/16/10/7**; full program 136 =
> **41/29/49/17**. Parked unchanged. Items whose discharging PRs are still open — (f) via #1274, (g) via
> #1234, (d) via #1203 — were examined and deliberately NOT moved; their moves stay owned by those PRs.

> **Re-grade — 2026-12-16 (desk, coord issue #1043, against main `739bb4075`).** Twenty items' statuses ARE
> re-judged here, each on evidence read first-hand (full record: `bar-ledger-regrade-2026-12-16`). The five
> launch (d) Onboarding + first-run rows move **BUILT-UNPROVEN → PROVEN** — PR #1203 landed (merge `2c642924`)
> at its delta-audited head with all five onboarding walks PASS on staging. The ten parked (d) rows move
> **BUILT-UNPROVEN → PROVEN** — PR #1205 landed (squash `1882ca345`) with the ten `registry_only` onboarding
> walks PASS 5/5 steps each. And the five launch (g) Claims rows move **OWED → BUILT-UNPROVEN** — PR #1234's
> claims pass landed (merge `a70b823e`); this is a grade move, not a pass: the pass's own determination is that
> (g) does NOT yet pass for any of the five (register granularity, remaining catalogued overclaims, founder
> calls outstanding). Counts move by twenty: launch queue 56 = **28/19/2/7**; parked 80 = **28/3/39/10**; full
> program 136 = **56/22/41/17**. Still **0 of the 5 launch verticals at PROMISED.**

> **Ledger update — 2026-12-20 (desk, coord issue #1043; founder authorization: Tom, main chat, 2026-12-20, 'Go ahead', renewed in plain words ~20:06 ET, 'you have my go ahead for 1').** Ten items' statuses ARE re-judged here, each on evidence read first-hand (records: `bar-ledger-regrade-2026-12-17`, `claims-repass-tax-g-2026-12-18`, `claims-repass-wholesale-f-2026-12-18`, `claims-repass-wholesale-g-2026-12-20`, `audit-pr1516-2026-12-19` — desk records). `P-13` moves **OWED → BUILT-UNPROVEN** (the 2026-12-17 re-grade: PR #1424's PP-2 sub-leg landed with its audit). The five launch (g) rows carry appended 2026-12-17 notes (batches D #1425 / E #1426 landed as cure batches; statuses unchanged except where a re-pass below moves them). `tax_lien_deed` (g) moves **BUILT-UNPROVEN → PROVEN** — its re-pass's sole condition, the T-2 register line, landed as PR #1489 (merge `5f8f97ec0`). `residential_wholesaler` (f) moves **BUILT-UNPROVEN → PROVEN** — its re-pass's sole condition, the FI-3 rider, landed in PR #1459 (merge `c41bd2125`) and is read back on main. `residential_wholesaler` (g) moves **BUILT-UNPROVEN → PROVEN** — its successor re-pass (record `claims-repass-wholesale-g-2026-12-20`, graded at main `8941be850`) verified all nine catalogued claims with no FAILs. The six outstanding parked (b) rows (`multifamily`, `commercial`, `short_term_rental`, `mobile_home`, `creative_finance`, `agent_investor`) move **→ PROVEN** on PR #1516's audit (merge `ffcc797a5`). Counts move by ten: launch queue 56 = **31/17/1/7**; parked 80 = **34/2/34/10**; full program 136 = **65/19/35/17**. Still **0 of the 5 launch verticals at PROMISED** — Tax and Wholesale each stand 7 of 8, their (h) graduations the lone remaining rows.
>
> **Follow-on ledger update — 2026-12-20 (desk, coord issue #1043; the same founder authorization line as the update above: Tom, main chat, 2026-12-20, 'you have my go ahead for 1').** Three items' statuses ARE re-judged here, each on a successor re-pass graded at main `003a48854` (records: `claims-repass-land-f-2026-12-20`, `claims-repass-land-g-2026-12-20`, `claims-repass-note-g-2026-12-20` — desk records; the only main advance since grading is PR #1562 itself, ledger files only). `land_flipper` (f) moves **BUILT-UNPROVEN → PROVEN** — L-G1 closed in its graded cure form, W-G4 cured, the FI-6 Land Terms rider on main in PR #1459, and ToS §17 rewritten by PR #1455; the residuals L-G2 (LOW) and the founder-ruled W-E7 are named non-blocking. `land_flipper` (g) moves **BUILT-UNPROVEN → PROVEN** — every catalogued land claim verified and the original pass's five conditions discharged. `note_investor` (g) moves **BUILT-UNPROVEN → PROVEN** — every catalogued note claim verified; N-8 is the record's one openly-flagged judgment call (graded on (a)/(b) proof plus the registered N-11 line, under the desk's Brief 1 completion set — see the row), N-9 is excluded by design, and the (e)/(f) dependence is discharged claim-by-claim with both rows unchanged. Counts move by three: launch queue 56 = **34/14/1/7**; parked 80 = **34/2/34/10** (unchanged); full program 136 = **68/16/35/17**. Still **0 of the 5 launch verticals at PROMISED** — Tax, Wholesale and Land each stand 7 of 8, their (h) graduations the lone remaining rows; Note and Buy-and-Hold stand 5 of 8.

> **Graduation ledger update — 2026-12-21 (desk, coord issue #1043; founder authorization: Tom, directly, main chat, 2026-12-21 ~07:43 ET, 'Clear the whole pile as recommended' — decision-pile item 13).** Three items' statuses ARE re-judged here, each on the founder's graduation call — for an (h) row the founder's act is itself the evidence. `tax_lien_deed` (h) moves **FOUNDER-GATED → PROVEN**, `residential_wholesaler` (h) moves **FOUNDER-GATED → PROVEN**, and `land_flipper` (h) moves **FOUNDER-GATED → PROVEN**. Each vertical's other seven rows already stood PROVEN (Tax and Wholesale completed 2026-12-20 in PR #1562; Land in PR #1565), so each call graduates its vertical to PROMISED. Counts move by three: launch queue 56 = **37/14/1/4**; parked 80 = **34/2/34/10** (unchanged); full program 136 = **71/16/35/14**. **3 of the 5 launch verticals at PROMISED** (Tax, Wholesale, Land); Note and Buy-and-Hold stand 5 of 8, their (h) rows still founder-gated alongside P-6 and P-11. The prod deploy hold is unchanged — graduation is a bar determination, not a deployment.
>
> **Ledger update — 2026-12-21 (desk, coord issue #1043; founder authorization: Tom, directly, main chat, 2026-12-21 21:11 ET, 'Go ahead and' — the typed go-ahead for this ledger checkout, given in direct reply to the desk's request, alongside his standing direction the same evening, 'Please keep everything moving as productive as possible').** One item's status IS re-judged here, on the closure terms its successor re-pass set. `buy_and_hold` (f) moves **BUILT-UNPROVEN → PROVEN** — the re-pass (record `claims-repass-buy-and-hold-f-2026-12-20`, graded at main `003a48854`) verified every paper condition first-hand (FI-5 rider in PR #1459; B-G1 and FI-8 by PR #1457; FI-2 / X-G1 by PR #1455; B-G2 standing) and failed the row on exactly two items, closing it by read-back on their landings with no second re-pass: the B-G4 disposition-letter legend, cured by PR #1563 (own Tier A audit MERGEABLE, closing the item by read-back; landed in the #1604 landing train, merge `9e69c48004`), and the tenant-erasure verification, built as Cure 3 in PR #1593 (full audit MERGEABLE; landed at merge `1aaea7765`). Both closure conditions stand read back on main. Counts move by one: launch queue 56 = **38/13/1/4**; parked 80 = **34/2/34/10** (unchanged); full program 136 = **72/15/35/14**. Still **3 of the 5 launch verticals at PROMISED** — Buy-and-Hold stands 6 of 8 and Note 5 of 8, their (h) rows still founder-gated alongside P-6 and P-11.
>
## Totals

### Launch queue — core five verticals + platform (the launch denominator, from 2026-12-08)

| Scope | Items | PROVEN | BUILT-UNPROVEN | OWED | FOUNDER-GATED |
|---|---|---|---|---|---|
| Core five verticals × (a)–(h) | 40 | 35 | 3 | 0 | 2 |
| Platform P-1…P-16 | 16 | 3 | 10 | 1 | 2 |
| **Launch queue** | **56** | **38** | **13** | **1** | **4** |

Arithmetic: core five PROVEN 5+8+8+6+8 = 35 · BUILT-UNPROVEN 2+0+0+1+0 = 3 · OWED 0+0+0+0+0 = 0 · FOUNDER-GATED 1+0+0+1+0 = 2 (40 items). Platform 3/10/1/2 (16 items). Launch queue = 40 + 16 = **56 items: 38 PROVEN · 13 BUILT-UNPROVEN · 1 OWED · 4 FOUNDER-GATED** (38 + 13 + 1 + 4 = 56 ✓). Tallied programmatically from the per-item records in `bar-ledger.json`. At this amendment (ledger update 2026-12-21): **3 of the 5 launch verticals at PROMISED (Tax, Wholesale, Land).**

### Parked — the other ten verticals (post-launch releases)

| Scope | Items | PROVEN | BUILT-UNPROVEN | OWED | FOUNDER-GATED |
|---|---|---|---|---|---|
| Ten parked verticals × (a)–(h) | 80 | 34 | 2 | 34 | 10 |
| **Parked total** | **80** | **34** | **2** | **34** | **10** |

Arithmetic: PROVEN 5+3+4+3+3+4+3+3+4+2 = 34 · BUILT-UNPROVEN 0+0+0+0+0+0+0+1+1+0 = 2 · OWED 2+4+3+4+4+3+4+3+2+5 = 34 · FOUNDER-GATED 10×1 = 10 (80 items; 34 + 2 + 34 + 10 = 80 ✓).

### Full program (historical record, Entry 47 — one item corrected 2026-12-08, three items corrected 2026-12-09, two re-graded 2026-12-11, twenty re-graded 2026-12-16, ten items updated 2026-12-20, three more items updated 2026-12-20, three items updated 2026-12-21, one more item updated 2026-12-21)

| Scope | Items | PROVEN | BUILT-UNPROVEN | OWED | FOUNDER-GATED |
|---|---|---|---|---|---|
| 15 verticals × (a)–(h) | 120 | 69 | 5 | 34 | 12 |
| Platform P-1…P-16 | 16 | 3 | 10 | 1 | 2 |
| **Full program** | **136** | **72** | **15** | **35** | **14** |

Mechanical check: launch 56 + parked 80 = 136 ✓ · PROVEN 38 + 34 = 72 ✓ · BUILT-UNPROVEN 13 + 2 = 15 ✓ · OWED 1 + 34 = 35 ✓ · FOUNDER-GATED 4 + 10 = 14 ✓ — the counts in this file and in `bar-ledger.json` were tallied programmatically from the per-item records. They supersede the Entry 47 headline (PROVEN 40 · BUILT-UNPROVEN 30 · OWED 49 · FOUNDER-GATED 17) by the 2026-12-08 reconciliation of `residential_wholesaler` (e), the 2026-12-09 grading of three (f) items, the 2026-12-11 re-grade of `residential_wholesaler` (e) and `P-1`, the 2026-12-16 re-grade of twenty (d)/(g) items, and the 2026-12-20 ledger update of ten items (P-13, tax_lien_deed (g), residential_wholesaler (f), residential_wholesaler (g), and the six outstanding parked (b) rows), and the follow-on ledger update of three items (land_flipper (f), land_flipper (g), note_investor (g)), and the graduation ledger update of three items (tax_lien_deed (h), residential_wholesaler (h), land_flipper (h)), and the ledger update of one item (buy_and_hold (f)).

Status key: **PROVEN** = bar item met with proof in hand · **BUILT-UNPROVEN** = substantial built/walked evidence exists, but the bar's proof form is not met · **OWED** = work not started / not on record · **FOUNDER-GATED** = cannot clear without the founder's act, even when the other items are met.

A vertical is PROMISED only at 7 PROVEN + its (h) founder act taken. At Entry 47: **0 of 15 verticals at PROMISED.**

## Launch queue — core-five vertical items (40)

### Note investor (`note_investor`) — PROVEN 5 · BUILT-UNPROVEN 2 · OWED 0 · FOUNDER-GATED 1

| Bar | Item | Status | Evidence pointer |
|---|---|---|---|
| (a) | Journey proof, in-repo | PROVEN | promised-scorecard-2026-11.md §7 (green harness re-walk record) |
| (b) | Code evidence at DECIDED (gradeable) | PROVEN | promised-scorecard-2026-11.md §11 (PR #645 landed) |
| (c) | Pax wiring | PROVEN | promised-scorecard-2026-11.md Entry 47 (Pax exercise record) |
| (d) | Onboarding + first-run | PROVEN | RE-GRADED 2026-12-16 — PR #1203 landed (merge 2c642924, 2026-12-11) at delta-audited head a811ed546 (MERGEABLE, zero defects; delta = walked head faec2dd + bring-current + the one-line tax checklist re-pin); all five onboarding walks PASS on staging (walks-bar-d-1203-1211-2026-12-11.md; tax re-run PASS 5/5, org 251, on main a70b823e44; Dec-7 runs 5/5 PASS, walk-bar-d-launch5-2026-12.md); merged tree carries the re-pinned spec (blob read at 2c642924). Re-grade record: bar-ledger-regrade-2026-12-16. |
| (e) | Support drills | BUILT-UNPROVEN | promised-scorecard-2026-11.md §1 (note_investor gap-sheet verdict, Step 0 pass) |
| (f) | Liability / paper pass | BUILT-UNPROVEN | promised-scorecard-2026-11.md §1 (note_investor gap-sheet verdict, Step 0 pass) |
| (g) | Claims | PROVEN | RE-PASS 2026-12-20 — the successor claims re-pass for note_investor (g) (record: claims-repass-note-g-2026-12-20, graded at main 003a48854; live staging served copies of the onboarding, changelog and checklist JSONs identical to the repo copies at that main) determined every catalogued note claim verified: N-1 / N-2 substantiated and registered (register TRUST_LINES + ladder money.custody E1; the register line for the import claim in scripts/audit-public-claims.ts); N-7 / N-11 registered by PR #1466 on the in-repo (a) re-walk record (docs/evidence/2026-11-23/note-investor-a-rewalk.md, 14/14 PASS — the placement the 2026-12-17 note named as the owed act); N-4 cured by scoping and registered in its scoped form ('servicing on schedule, scoped (N-4)'); N-3, N-6, N-10, N-13, N-14 cured (scoping, the 'Illustrative example' label, narrowing) and re-verified verbatim at that main; N-5 cured in the original pass; N-12 re-scoped and spot-verified verbatim on the TX and FL /learn pages (CA/GA/OH rest on the PR #1433 re-scope build and the learn audit's Pass 2/3 pins — the record names this limitation); N-15 substantiated in code (the disclosure-refusal machinery re-verified at main); N-16 / N-17 not outward claims. N-9 is EXCLUDED BY DESIGN, named not graded: its copy is pulled from the surfaces and the servicing-for-others product is a founder-gated regulated-edge decision. N-8 is the record's one openly-flagged judgment call, carried here as the record states it: N-8 has no register line of its own and is graded VERIFIED on (a)/(b) proof (the re-walk carried an imported book through the delinquency ladder; noteRepo schedules; shared/notes/delinquency.ts), its ladder half tracing to the registered N-11 line and its only named dependence, (d), PROVEN — the desk's Brief 1 (g-reread-briefs-2026-12-17) defined this vertical's register-completion set as exactly N-7 / N-11 / N-4, and the re-pass graded against that determination rather than widening the set after the fact. The original pass's condition 3 is discharged by the record's claim-by-claim determination that no surviving note claim leans on (e) or (f); both rows stay BUILT-UNPROVEN, unchanged by this flip. G2-5's scoped lift makes Note's verified claims publishable on in-app surfaces; public marketing stays held to the founder's P-6 launch call. → PROVEN. Note stands 5 of 8 rows PROVEN; (h) remains the founder's graduation call. |
| (h) | Landing graduation eligibility | FOUNDER-GATED | promised-scorecard-2026-11.md §1 (note_investor gap-sheet verdict, Step 0 pass) |

### Tax lien / deed (`tax_lien_deed`) — PROVEN 8 · BUILT-UNPROVEN 0 · OWED 0 · FOUNDER-GATED 0

| Bar | Item | Status | Evidence pointer |
|---|---|---|---|
| (a) | Journey proof, in-repo | PROVEN | promised-scorecard-2026-11.md §14 (PR #736 T1 re-walk landed) |
| (b) | Code evidence at DECIDED (gradeable) | PROVEN | promised-scorecard-2026-11.md §8 (PR #647 landed) |
| (c) | Pax wiring | PROVEN | promised-scorecard-2026-11.md §6 (PR #694 landed) |
| (d) | Onboarding + first-run | PROVEN | RE-GRADED 2026-12-16 — PR #1203 landed (merge 2c642924, 2026-12-11) at delta-audited head a811ed546 (MERGEABLE, zero defects; delta = walked head faec2dd + bring-current + the one-line tax checklist re-pin); all five onboarding walks PASS on staging (walks-bar-d-1203-1211-2026-12-11.md; tax re-run PASS 5/5, org 251, on main a70b823e44; Dec-7 runs 5/5 PASS, walk-bar-d-launch5-2026-12.md); merged tree carries the re-pinned spec (blob read at 2c642924). Re-grade record: bar-ledger-regrade-2026-12-16. |
| (e) | Support drills | PROVEN | promised-scorecard-2026-11.md §20 (PR #816 landed) |
| (f) | Liability / paper pass | PROVEN | promised-scorecard-2026-11.md §9 (paper re-pass record) |
| (g) | Claims | PROVEN | RE-PASS 2026-12-18 — the successor claims re-pass for tax_lien_deed (g) (record: claims-repass-tax-g-2026-12-18, graded at main 3eabe6489, staging served-copy reads) determined every catalogued tax claim cured or registered: T-1 / T-3 registered with in-repo proof in batch E (#1426, merge 5bb0931ba); T-4 / T-5 / T-6 cured; T-7 / T-8 substantiated under the original pass's standard; the batch F help/glossary population PASS (#1467); (d) and (f) PROVEN for this vertical; the Dec-8 publication HOLD scoped-lifted in-app by founder ruling G2-5 (2026-12-17). Exactly one condition stayed open: the T-2 register line tracing 'bring in your certificates' (capability built in #1468, merge cf87fae54). That line landed as PR #1489 (merge 5f8f97ec0; pinned by tests/unit/taxCertificatesClaimRegistered.test.ts), discharging the re-pass's sole condition — on the re-pass record's own terms no second re-pass is needed. → PROVEN. Tax stands 7 of 8 rows PROVEN; (h) remains the founder's graduation call. |
| (h) | Landing graduation eligibility | PROVEN | GRADUATION 2026-12-21 — founder graduation call (Tom, directly, main chat, 2026-12-21 ~07:43 ET: 'Clear the whole pile as recommended', decision-pile item 13): tax_lien_deed is GRADUATED to PROMISED. The (h) row was this vertical's lone remaining row — the other seven stand PROVEN, (g) most recently (2026-12-20, PR #1562, on the successor claims re-pass). → PROVEN. Tax lien / deed stands 8 of 8 rows PROVEN and is at PROMISED. |

### Wholesale (`residential_wholesaler`) — PROVEN 8 · BUILT-UNPROVEN 0 · OWED 0 · FOUNDER-GATED 0

| Bar | Item | Status | Evidence pointer |
|---|---|---|---|
| (a) | Journey proof, in-repo | PROVEN | promised-scorecard-2026-11.md §25 Entry 45 (PR #1014; docs/evidence/2026-12-03/wholesale-journey-walk.md) |
| (b) | Code evidence at DECIDED (gradeable) | PROVEN | promised-scorecard-2026-11.md §1 (residential_wholesaler gap-sheet verdict, Step 0 pass) |
| (c) | Pax wiring | PROVEN | promised-scorecard-2026-11.md §25 Entry 37 (Pax exercise record) |
| (d) | Onboarding + first-run | PROVEN | RE-GRADED 2026-12-16 — PR #1203 landed (merge 2c642924, 2026-12-11) at delta-audited head a811ed546 (MERGEABLE, zero defects; delta = walked head faec2dd + bring-current + the one-line tax checklist re-pin); all five onboarding walks PASS on staging (walks-bar-d-1203-1211-2026-12-11.md; tax re-run PASS 5/5, org 251, on main a70b823e44; Dec-7 runs 5/5 PASS, walk-bar-d-launch5-2026-12.md); merged tree carries the re-pinned spec (blob read at 2c642924). Re-grade record: bar-ledger-regrade-2026-12-16. |
| (e) | Support drills | PROVEN | RE-GRADED 2026-12-11 — the return condition stated in the 2026-12-08 reconciliation is discharged: PR #1240 (the fee-per-close surface — Drill 4's dashboard-average leg as founder-defined 2026-12-08) landed 2026-12-10 (merge 49041f470b) with its audit: audit-pr1240-2026-12.md found no PR-intrinsic defect (sole blocker was the pre-existing DEFECT-0273 main red), the 2026-12-09 re-verification confirmed that blocker gone on main and required no code re-audit if the composed delta stayed the audited 5 files — the landed delta is exactly those 5 files (+625/−0) and the merge commit's check-runs settled 35 success / 1 skipped / 0 failures (read first-hand via the GitHub API, 2026-12-11). Drills 1/2 PASS, drill 3 PASS via the WS-DEF-1 cure addendum (docs/evidence/2026-11-25/wholesale-support-drills-ws-def1-cure.md; PR #857 landed), drill 1's payout leg retracted by founder ruling 2026-12-08. |
| (f) | Liability / paper pass | PROVEN | RE-PASS 2026-12-18 — the successor (f) re-pass for residential_wholesaler (record: claims-repass-wholesale-f-2026-12-18, graded at main 0ed3efe66) found every (f) condition met except one: W-G1 closed by founder ruling G2-2 + PR #1456 (merge 556fb3996 — unreviewed unrestricted rows warn + acknowledgement, TX reconciled); W-G4 cured; ToS §17 rewritten by #1455 (Terms v1.2, guarantee language gone). The sole blocker was the FI-3 Wholesale Terms rider, drafted to the founder-approved G2-4 spec inside PR #1459 but unlanded. PR #1459 has since landed (merge c41bd2125) and the rider is read back on main at docs/legal/riders/wholesale-terms-rider.md (DRAFT paper — publication remains the founder's P-6 launch call; landing is what the (f) condition requires). On the re-pass record's closure path, no second re-pass is needed. → PROVEN. Residual non-blocker: the W-E7 data-licence holder question (open founder item since 2026-10-20), recorded for a future founder pile. |
| (g) | Claims | PROVEN | RE-PASS 2026-12-20 — the successor claims re-pass for residential_wholesaler (g) (record: claims-repass-wholesale-g-2026-12-20, graded at main 8941be850, staging served-copy reads) determined Wholesale (g) PASSES: every catalogued wholesale claim verified — W-T substantiated on (a)–(f) proof with the derived register source in place; W-1 / W-3 / W-4 / W-5 / W-7 cured (removal/narrowing cures, batch D #1425) and re-verified verbatim at main and, where the surface is served data, on staging; W-6 / W-8 determined not product claims; W-2 registered by PR #1527, its truth leg proven on the landed #1456 behaviour and its trace leg discharged by the desk determination of 2026-12-20 (w2-discharge-determination-2026-12-20, DISCHARGED WITH A NOTE — the one-line #1456 citation follow-up is specced to the lane on #1043 comment 7898208198, non-blocking). The original pass's four conditions are all discharged: (f) PROVEN (this update), (d) PROVEN, the W-3 / W-5 founder calls discharged in the dated-correction and singular-starter cures, and the revenue-loop register line in the register. No claim FAILS. → PROVEN. Wholesale stands 7 of 8 rows PROVEN; (h) remains the founder's graduation call. Residual non-blocker: the W-E7 data-licence holder question was ruled by the founder 2026-12-20 (the customer bears the permitted-use duty; the clause rides the wholesale rider at the publication pass). |
| (h) | Landing graduation eligibility | PROVEN | GRADUATION 2026-12-21 — founder graduation call (Tom, directly, main chat, 2026-12-21 ~07:43 ET: 'Clear the whole pile as recommended', decision-pile item 13): residential_wholesaler is GRADUATED to PROMISED. The (h) row was this vertical's lone remaining row — the other seven stand PROVEN, (f) and (g) most recently (2026-12-20, PR #1562, on the successor re-passes). → PROVEN. Wholesale stands 8 of 8 rows PROVEN and is at PROMISED. |

### Buy-and-Hold (`buy_and_hold`) — PROVEN 6 · BUILT-UNPROVEN 1 · OWED 0 · FOUNDER-GATED 1

| Bar | Item | Status | Evidence pointer |
|---|---|---|---|
| (a) | Journey proof, in-repo | PROVEN | promised-scorecard-2026-11.md §25 Entry 40 (PR #1011; docs/evidence/2026-12-03/buy-and-hold-journey-walk.md) |
| (b) | Code evidence at DECIDED (gradeable) | PROVEN | promised-scorecard-2026-11.md §1 (buy_and_hold gap-sheet verdict, Step 0 pass) |
| (c) | Pax wiring | PROVEN | promised-scorecard-2026-11.md §20 (walk exercise legs) |
| (d) | Onboarding + first-run | PROVEN | RE-GRADED 2026-12-16 — PR #1203 landed (merge 2c642924, 2026-12-11) at delta-audited head a811ed546 (MERGEABLE, zero defects; delta = walked head faec2dd + bring-current + the one-line tax checklist re-pin); all five onboarding walks PASS on staging (walks-bar-d-1203-1211-2026-12-11.md; tax re-run PASS 5/5, org 251, on main a70b823e44; Dec-7 runs 5/5 PASS, walk-bar-d-launch5-2026-12.md); merged tree carries the re-pinned spec (blob read at 2c642924). Re-grade record: bar-ledger-regrade-2026-12-16. |
| (e) | Support drills | PROVEN | promised-scorecard-2026-11.md §20 (PR #808 landed) |
| (f) | Liability / paper pass | PROVEN | RE-PASS CLOSURE 2026-12-21 — the successor (f) re-pass for buy_and_hold (record: claims-repass-buy-and-hold-f-2026-12-20, graded at main 003a48854) verified every paper condition in the (f) proof form first-hand — FI-5 Buy-and-Hold Terms rider on main in PR #1459 (the founder-approved G2-4 riders package); B-G1 ToS §8 FCRA reconciled with the records-only screening product and FI-8 DPA naming tenants and applicants, both by PR #1457; FI-2 / X-G1 ToS §17 e-sign rewrite by PR #1455 (Terms v1.2); B-G2 lease-packet legend cure standing — and failed the row on exactly two items, closing it by read-back on their landings with no second re-pass (the Tax T-2 / Wholesale FI-3 pattern): (1) B-G4 — the deposit disposition letter carried no document legend. Cured by PR #1563: server/services/rental/depositDisposition.ts imports DISCLAIMER_DOCUMENT_TEMPLATE from ../legalDisclaimers (L31) and appends it as the letter's closing line (L209 — read back at current main), the same constant the lease packet prints (B-G2), and tests/unit/acreosDocumentsCarryLegend.test.ts now pins the disposition-letter builder's output. Its own Tier A audit (audit-pr1563-2026-12-21) is MERGEABLE and closed the item by that read-back; #1563 landed in the #1604 landing train (merge 9e69c48004). (2) Tenant-erasure verification — never run at the re-pass; no tenant-subject DSAR/erasure path existed. Built as Cure 3 in PR #1593: the tenant is a DSAR subject — export of the tenant's own rental records only; erasure anonymizing tenant PII and deleting lapsed-window screenings while rent-ledger records are retained under the RETENTION_REQUIRED_SCREENING_RECORDS refusal (730 days from the screening decision, per-org configurable; legal hold answers 423; a second erasure answers already-erased), pinned by the tenantDsarDrill realdb family — landed at merge 1aaea7765 on its own full audit's MERGEABLE verdict (audit-pr1593-2026-12-21). Both closure conditions stand read back on main. → PROVEN. Buy-and-Hold stands 6 of 8 rows PROVEN; (g) remains BUILT-UNPROVEN and (h) the founder's graduation call. |
| (g) | Claims | BUILT-UNPROVEN | RE-GRADED 2026-12-16 — PR #1234 landed (merge a70b823e, 2026-12-11; audit-pr1234-2026-12.md + delta): the bar-(g) claims pass is on record (140-file outward-copy walk; per-vertical determinations in docs/evidence/2026-12-08/claims-pass-*.md; four overclaims cured removal-only and pinned on rendered/served surfaces, mutations M1–M7 red on reintroduction). The pass's own determination is that (g) does NOT pass for this vertical — the proof form (every outward claim traces to a register line proven by (a)–(f)) is not met: register granularity, remaining catalogued overclaims, founder calls outstanding. OWED no longer describes the row → BUILT-UNPROVEN. Re-grade record: bar-ledger-regrade-2026-12-16. RE-GRADE NOTE 2026-12-17 — batches D (#1425, merge 3fcff802e) and E (#1426, merge 5bb0931ba) landed as cure batches: batch D cured the nine still-live copy rows (N-10, W-3, W-4, W-5, W-7/B-8, B-2, L-10, L-11, L-12) by removal or rewrite-to-true, each pinned with mutation proof; batch E cured the register-granularity blocker — scripts/audit-public-claims.ts now reads the in-app copy population (onboarding finish + checklist modules, customer changelog, persona vocabulary) with liveness / completeness / verification passes, vacuity floors and anchor locality; register state 52 verified / 0 unverified / 0 structural failures. Follow-ons #1432 (merge 4288756f5) and #1433 (merge ea3b5ba78) made L-18 true (usury hard blocks). Status unchanged: batches D/E are cure batches, not a successor pass — no re-pass determination has re-run the proof form since #1234, and the Dec-8 claims-publication HOLD stands (scoped-lifted in-app only by founder ruling G2-5, 2026-12-17). Remaining blockers for this vertical: B-6 (f)-dependent; B-1 rent-roll import path unwalked.. Re-grade record: bar-ledger-regrade-2026-12-17. |
| (h) | Landing graduation eligibility | FOUNDER-GATED | promised-scorecard-2026-11.md §1 (buy_and_hold gap-sheet verdict, Step 0 pass) |

### Land (`land_flipper`) — PROVEN 8 · BUILT-UNPROVEN 0 · OWED 0 · FOUNDER-GATED 0

| Bar | Item | Status | Evidence pointer |
|---|---|---|---|
| (a) | Journey proof, in-repo | PROVEN | promised-scorecard-2026-11.md §25 Entry 5 (PR #943; docs/evidence/2026-11-26/land-journey-walk.md) |
| (b) | Code evidence at DECIDED (gradeable) | PROVEN | promised-scorecard-2026-11.md §1 (land_flipper gap-sheet verdict, Step 0 pass) |
| (c) | Pax wiring | PROVEN | promised-scorecard-2026-11.md §19 (walk exercise leg) |
| (d) | Onboarding + first-run | PROVEN | RE-GRADED 2026-12-16 — PR #1203 landed (merge 2c642924, 2026-12-11) at delta-audited head a811ed546 (MERGEABLE, zero defects; delta = walked head faec2dd + bring-current + the one-line tax checklist re-pin); all five onboarding walks PASS on staging (walks-bar-d-1203-1211-2026-12-11.md; tax re-run PASS 5/5, org 251, on main a70b823e44; Dec-7 runs 5/5 PASS, walk-bar-d-launch5-2026-12.md); merged tree carries the re-pinned spec (blob read at 2c642924). Re-grade record: bar-ledger-regrade-2026-12-16. |
| (e) | Support drills | PROVEN | promised-scorecard-2026-11.md §21 (PR #838 landed) |
| (f) | Liability / paper pass | PROVEN | RE-PASS 2026-12-20 — the successor (f) re-pass for land_flipper (record: claims-repass-land-f-2026-12-20, graded at main 003a48854) determined every condition in the (f) proof form met, each verified first-hand at that main: L-G1 closed in its graded cure form — the land-contract generator consults the disclosure registry and refuses with DisclosureRequiredError wherever the registry names a contract-for-deed requirement (server/services/documents.ts, read in code; the PDF still carries DISCLAIMER_DOCUMENT_TEMPLATE); W-G4 cured and standing (withAcreosDocumentLegend on the shared template path, pinned by tests/unit/acreosDocumentsCarryLegend.test.ts; verified first-hand in the Wholesale (f) re-pass, 2026-12-18); FI-6 closed — the Land Terms rider is on main at docs/legal/riders/land-terms-rider.md (PR #1459, the founder-approved G2-4 riders package), carrying L1 creditor role, L2 land contracts + land-sale disclosures, L3 'a servicing tool, not a servicer of record' (also reconciling ToS §2), and L4 the house-mail lane (DRAFT paper — publication remains the founder's P-6 launch call; landing is what the (f) condition requires); FI-2 / X-G1 closed — ToS §17 rewritten by PR #1455 (Terms v1.2, checklist form; 'same legal effect' = 0 hits at main). Residuals named in the record, non-blocking under the pass's own form: L-G2 (LOW — the seller-facing offer-letter PDF prints the operator-addressed legend) and W-E7, the data-licence holder question — ruled by the founder 2026-12-20 (the customer bears the permitted-use duty for data they pull; the clause rides the rider at the publication pass). → PROVEN. (h) remains the founder's graduation call. |
| (g) | Claims | PROVEN | RE-PASS 2026-12-20 — the successor claims re-pass for land_flipper (g) (record: claims-repass-land-g-2026-12-20, graded at main 003a48854; live staging served copies of the onboarding, changelog and checklist JSONs identical to the repo copies at that main) determined every catalogued land claim verified: L-R1 registered and substantiated (register lines in scripts/audit-public-claims.ts with their backing sources); L-18 VERIFIED — true in code (PR #1432 usury hard block + #1433) with the /learn copy property-scoped to the code; L-1 / L-2 cured in the original pass (removals pinned by tests/unit/launchVerticalClaimsCured.test.tsx); L-3–L-9, L-11–L-17 and L-19 cured — removal, narrowing, or dated correction (batches D/E, the G2-1 conformance, PR #1465) — and spot-verified verbatim at that main, on staging where the surface is served data; L-10 cured in both copy and product (the Map blind-offer composer pulls county comps and a failed pull throws rather than posting zero comps; pinned by tests/unit/mapBlindOfferComposer.test.ts); L-5 conformed to founder ruling G2-1 verbatim with its consent-sentence residual landed as PR #1465; the cross-cutting JSON-LD / landing-naming row cured. The original pass's five conditions are all discharged: (f) PROVEN (the same-day Land (f) re-pass), the /learn pages rewritten to what the code does with audit-learn-pages.ts extended (Pass 2/3), the changelog and landing overclaims decided and cured, the Map blind-offer path fixed in product, and (d) PROVEN. G2-5's scoped lift makes Land's verified claims publishable on in-app surfaces; the /learn and landing surfaces are public marketing and stay held to the founder's P-6 launch call. → PROVEN. Land stands 7 of 8 rows PROVEN; (h) remains the founder's graduation call. |
| (h) | Landing graduation eligibility | PROVEN | GRADUATION 2026-12-21 — founder graduation call (Tom, directly, main chat, 2026-12-21 ~07:43 ET: 'Clear the whole pile as recommended', decision-pile item 13): land_flipper is GRADUATED to PROMISED. The (h) row was this vertical's lone remaining row — the other seven stand PROVEN, (f) and (g) most recently (2026-12-20, PR #1565, on the successor re-passes). → PROVEN. Land stands 8 of 8 rows PROVEN and is at PROMISED. |

## Launch queue — platform items (16)

| ID | Item | Status | Evidence pointer |
|---|---|---|---|
| P-1 | Journey-proof harness | PROVEN | RE-GRADED 2026-12-11 — the §1.1 three-part proof form (declarative spec format + CI realdb rehearsal runner + staging runner writing the record into the repo) is discharged: the spec format and staging runner stand on main since the harness build, and the rehearsal runner's last gap — notes + tax harness tests, the named remaining act after the desk's 2026-12-01 re-verification found the rehearsal wired for 1 of 3 specs — was built in PR #1284, audited MERGEABLE WITH NOTES with zero defects (audit-pr1284-2026-12.md; CI job logs read first-hand: notes 15/15 and tax 11/11 legs pass in CI on a real database; all five registered specs now run in the CI realdb rehearsal), and landed at its audited head 044a584e57 (merge c75fbe37a, 2026-12-11). |
| P-2 | Dimension 1 — Stranger onboarding & first-run | BUILT-UNPROVEN | promised-scorecard-2026-11.md §25 Entry 35 (CJ re-verification record) |
| P-3 | Dimension 2 — Every vertical at full strength | BUILT-UNPROVEN | promised-scorecard-2026-11.md §2 (platform gap-sheet verdict, Step 0 pass) |
| P-4 | Dimension 3 — Money core | BUILT-UNPROVEN | promised-scorecard-2026-11.md §2 (platform gap-sheet verdict, Step 0 pass) |
| P-5 | Dimension 4 — Support & trust surface | BUILT-UNPROVEN | promised-scorecard-2026-11.md §2 (platform gap-sheet verdict, Step 0 pass) |
| P-6 | Dimension 5 — Legal paper | FOUNDER-GATED | promised-scorecard-2026-11.md §2 (platform gap-sheet verdict, Step 0 pass) |
| P-7 | Dimension 6 — Data legality | PROVEN | promised-scorecard-2026-11.md §25 Entry 2 (gate-state read record) |
| P-8 | Dimension 7 — Reliability & ops | BUILT-UNPROVEN | promised-scorecard-2026-11.md §2 (platform gap-sheet verdict, Step 0 pass) |
| P-9 | Dimension 8 — Security | OWED | promised-scorecard-2026-11.md §2 (platform gap-sheet verdict, Step 0 pass) |
| P-10 | Dimension 9 — Performance & capacity | BUILT-UNPROVEN | promised-scorecard-2026-11.md §2 (platform gap-sheet verdict, Step 0 pass) |
| P-11 | Dimension 10 — Ads readiness itself | FOUNDER-GATED | promised-scorecard-2026-11.md §2 (platform gap-sheet verdict, Step 0 pass) |
| P-12 | Dimension 11 — The last 1% | BUILT-UNPROVEN | promised-scorecard-2026-11.md §13 (residual-register refresh record) |
| P-13 | Pax platform depth | BUILT-UNPROVEN | RE-GRADED 2026-12-17 — PP-2, the named P-13 sub-leg, landed slices 1–3 as PR #1424 (merge 67a4ba2fc, 2026-12-16; audit MERGEABLE WITH NOTES, zero defects, + delta): Pax accuracy harness (fidelity / fences / provenance / coverage scorers, 27 fences, 80-case bank) with zero-cost calibration on the recorded set in hand; supporting landings #1427 (Pax tool scope enforced at dispatch) and #1428. Not PROVEN: RW-P3 and memory unification unbuilt; PP-2 slice 4 (the pax.answers evidence-ladder lift) awaits the founder-approved measured run; the #1322 FD5 live exercise is still owed. Re-grade record: bar-ledger-regrade-2026-12-17. |
| P-14 | Autopilot residuals | BUILT-UNPROVEN | promised-scorecard-2026-11.md §2 (platform gap-sheet verdict, Step 0 pass) |
| P-15 | Security — Go CVE + picomatch posture | PROVEN | promised-scorecard-2026-11.md §2 (platform gap-sheet verdict, Step 0 pass) |
| P-16 | Fly CI rollout | BUILT-UNPROVEN | promised-scorecard-2026-11.md §2 (platform gap-sheet verdict, Step 0 pass) |

## Parked — post-launch releases (80 items)

The ten verticals below are **parked** under the founder's 2026-12-08 launch-scope ruling. They stay
`registry_only` at launch (signup refusal is enforced server-side). Their item statuses are preserved
verbatim from the Entry 47 transcription — parking changed placement only, not any status — except the ten
(d) rows, re-graded on evidence 2026-12-16 (see the re-grade note at the top). Each vertical
leaves this section as its own post-launch "now available" release once its items clear the bar and the
founder takes its (h) promotion act.

### Fix-and-Flip (`fix_and_flip`) — PARKED — PROVEN 5 · BUILT-UNPROVEN 0 · OWED 2 · FOUNDER-GATED 1

| Bar | Item | Status | Evidence pointer |
|---|---|---|---|
| (a) | Journey proof, in-repo | PROVEN | promised-scorecard-2026-11.md §25 Entry 7 (PR #947; docs/evidence/2026-12-01/fix-and-flip-journey-walk.md) |
| (b) | Code evidence at DECIDED (gradeable) | PROVEN | promised-scorecard-2026-11.md §1 (fix_and_flip gap-sheet verdict, Step 0 pass) |
| (c) | Pax wiring | PROVEN | promised-scorecard-2026-11.md §25 Entry 6 (re-walk Pax leg) |
| (d) | Onboarding + first-run | PROVEN | RE-GRADED 2026-12-16 — PR #1205 landed (squash 1882ca345, 2026-12-11); the ten registry_only onboarding walks PASS 5/5 steps each, run from main @1882ca345 with staging serving exactly that sha on both hosts (walks-1205-ten-verticals-2026-12-11.md; audit-pr1205-2026-12.md + delta). Re-grade record: bar-ledger-regrade-2026-12-16. |
| (e) | Support drills | OWED | promised-scorecard-2026-11.md §1 (fix_and_flip gap-sheet verdict, Step 0 pass) |
| (f) | Liability / paper pass | PROVEN | promised-scorecard-2026-11.md §25 Entry 22 (paper re-pass + rider placement) |
| (g) | Claims | OWED | promised-scorecard-2026-11.md §1 (fix_and_flip gap-sheet verdict, Step 0 pass) |
| (h) | Landing graduation eligibility | FOUNDER-GATED | promised-scorecard-2026-11.md §1 (fix_and_flip gap-sheet verdict, Step 0 pass) |

### Subdivider (`subdivider`) — PARKED — PROVEN 3 · BUILT-UNPROVEN 0 · OWED 4 · FOUNDER-GATED 1

| Bar | Item | Status | Evidence pointer |
|---|---|---|---|
| (a) | Journey proof, in-repo | PROVEN | promised-scorecard-2026-11.md §25 Entry 8 (PR #947; docs/evidence/2026-12-01/subdivider-journey-walk.md) |
| (b) | Code evidence at DECIDED (gradeable) | PROVEN | promised-scorecard-2026-11.md §10 (PR #716 landed) |
| (c) | Pax wiring | OWED | promised-scorecard-2026-11.md §1 (subdivider gap-sheet verdict, Step 0 pass) |
| (d) | Onboarding + first-run | PROVEN | RE-GRADED 2026-12-16 — PR #1205 landed (squash 1882ca345, 2026-12-11); the ten registry_only onboarding walks PASS 5/5 steps each, run from main @1882ca345 with staging serving exactly that sha on both hosts (walks-1205-ten-verticals-2026-12-11.md; audit-pr1205-2026-12.md + delta). Re-grade record: bar-ledger-regrade-2026-12-16. |
| (e) | Support drills | OWED | promised-scorecard-2026-11.md §1 (subdivider gap-sheet verdict, Step 0 pass) |
| (f) | Liability / paper pass | OWED | promised-scorecard-2026-11.md §1 (subdivider gap-sheet verdict, Step 0 pass) |
| (g) | Claims | OWED | promised-scorecard-2026-11.md §1 (subdivider gap-sheet verdict, Step 0 pass) |
| (h) | Landing graduation eligibility | FOUNDER-GATED | promised-scorecard-2026-11.md §1 (subdivider gap-sheet verdict, Step 0 pass) |

### Developer (`developer`) — PARKED — PROVEN 4 · BUILT-UNPROVEN 0 · OWED 3 · FOUNDER-GATED 1

| Bar | Item | Status | Evidence pointer |
|---|---|---|---|
| (a) | Journey proof, in-repo | PROVEN | promised-scorecard-2026-11.md §25 Entry 9 (PR #948; docs/evidence/2026-12-01/developer-journey-walk.md) |
| (b) | Code evidence at DECIDED (gradeable) | PROVEN | promised-scorecard-2026-11.md §15 (PR #758 landed) |
| (c) | Pax wiring | OWED | promised-scorecard-2026-11.md §1 (developer gap-sheet verdict, Step 0 pass) |
| (d) | Onboarding + first-run | PROVEN | RE-GRADED 2026-12-16 — PR #1205 landed (squash 1882ca345, 2026-12-11); the ten registry_only onboarding walks PASS 5/5 steps each, run from main @1882ca345 with staging serving exactly that sha on both hosts (walks-1205-ten-verticals-2026-12-11.md; audit-pr1205-2026-12.md + delta). Re-grade record: bar-ledger-regrade-2026-12-16. |
| (e) | Support drills | OWED | promised-scorecard-2026-11.md §1 (developer gap-sheet verdict, Step 0 pass) |
| (f) | Liability / paper pass | PROVEN | promised-scorecard-2026-11.md §25 Entry 27 (paper confirmation record) |
| (g) | Claims | OWED | promised-scorecard-2026-11.md §1 (developer gap-sheet verdict, Step 0 pass) |
| (h) | Landing graduation eligibility | FOUNDER-GATED | promised-scorecard-2026-11.md §1 (developer gap-sheet verdict, Step 0 pass) |

### Multifamily (`multifamily`) — PARKED — PROVEN 3 · BUILT-UNPROVEN 0 · OWED 4 · FOUNDER-GATED 1

| Bar | Item | Status | Evidence pointer |
|---|---|---|---|
| (a) | Journey proof, in-repo | OWED | promised-scorecard-2026-11.md §1 (multifamily gap-sheet verdict, Step 0 pass) |
| (b) | Code evidence at DECIDED (gradeable) | PROVEN | GRADED 2026-12-20 — PR #1516 (merge ffcc797a5) pins the six outstanding parked (b) desks as decided and gradeable for bar (b); its audit (audit-pr1516-2026-12-19.md, MERGEABLE WITH NOTES) determined the evidence supports PROVEN for this row: the vertical measures decided and gradeable through the bar's own specified measurement, credited through its own desk by the engine rule, with no FD1 reliance. → PROVEN (the flip rides this ledger-update PR, per the audit's own disposition). |
| (c) | Pax wiring | OWED | promised-scorecard-2026-11.md §1 (multifamily gap-sheet verdict, Step 0 pass) |
| (d) | Onboarding + first-run | PROVEN | RE-GRADED 2026-12-16 — PR #1205 landed (squash 1882ca345, 2026-12-11); the ten registry_only onboarding walks PASS 5/5 steps each, run from main @1882ca345 with staging serving exactly that sha on both hosts (walks-1205-ten-verticals-2026-12-11.md; audit-pr1205-2026-12.md + delta). Re-grade record: bar-ledger-regrade-2026-12-16. |
| (e) | Support drills | OWED | promised-scorecard-2026-11.md §1 (multifamily gap-sheet verdict, Step 0 pass) |
| (f) | Liability / paper pass | PROVEN | promised-scorecard-2026-11.md §25 Entry 25 (paper confirmation record) |
| (g) | Claims | OWED | promised-scorecard-2026-11.md §1 (multifamily gap-sheet verdict, Step 0 pass) |
| (h) | Landing graduation eligibility | FOUNDER-GATED | promised-scorecard-2026-11.md §1 (multifamily gap-sheet verdict, Step 0 pass) |

### Commercial (`commercial`) — PARKED — PROVEN 3 · BUILT-UNPROVEN 0 · OWED 4 · FOUNDER-GATED 1

| Bar | Item | Status | Evidence pointer |
|---|---|---|---|
| (a) | Journey proof, in-repo | PROVEN | promised-scorecard-2026-11.md §25 Entry 10 (PR #952; docs/evidence/2026-12-01/commercial-journey-walk.md) |
| (b) | Code evidence at DECIDED (gradeable) | PROVEN | GRADED 2026-12-20 — PR #1516 (merge ffcc797a5) pins the six outstanding parked (b) desks as decided and gradeable for bar (b); its audit (audit-pr1516-2026-12-19.md, MERGEABLE WITH NOTES) determined the evidence supports PROVEN for this row: the vertical measures decided and gradeable through the bar's own specified measurement, credited through its own desk by the engine rule, with no FD1 reliance. → PROVEN (the flip rides this ledger-update PR, per the audit's own disposition). |
| (c) | Pax wiring | OWED | promised-scorecard-2026-11.md §1 (commercial gap-sheet verdict, Step 0 pass) |
| (d) | Onboarding + first-run | PROVEN | RE-GRADED 2026-12-16 — PR #1205 landed (squash 1882ca345, 2026-12-11); the ten registry_only onboarding walks PASS 5/5 steps each, run from main @1882ca345 with staging serving exactly that sha on both hosts (walks-1205-ten-verticals-2026-12-11.md; audit-pr1205-2026-12.md + delta). Re-grade record: bar-ledger-regrade-2026-12-16. |
| (e) | Support drills | OWED | promised-scorecard-2026-11.md §1 (commercial gap-sheet verdict, Step 0 pass) |
| (f) | Liability / paper pass | OWED | promised-scorecard-2026-11.md §1 (commercial gap-sheet verdict, Step 0 pass) |
| (g) | Claims | OWED | promised-scorecard-2026-11.md §1 (commercial gap-sheet verdict, Step 0 pass) |
| (h) | Landing graduation eligibility | FOUNDER-GATED | promised-scorecard-2026-11.md §1 (commercial gap-sheet verdict, Step 0 pass) |

### Short-Term Rental (`short_term_rental`) — PARKED — PROVEN 4 · BUILT-UNPROVEN 0 · OWED 3 · FOUNDER-GATED 1

| Bar | Item | Status | Evidence pointer |
|---|---|---|---|
| (a) | Journey proof, in-repo | PROVEN | promised-scorecard-2026-11.md §25 Entry 33 (PR #980; docs/evidence/2026-12-01/short-term-rental-journey-walk.md) |
| (b) | Code evidence at DECIDED (gradeable) | PROVEN | GRADED 2026-12-20 — PR #1516 (merge ffcc797a5) pins the six outstanding parked (b) desks as decided and gradeable for bar (b); its audit (audit-pr1516-2026-12-19.md, MERGEABLE WITH NOTES) determined the evidence supports PROVEN for this row: the vertical measures decided and gradeable through the bar's own specified measurement, credited through its own desk by the engine rule, with no FD1 reliance. → PROVEN (the flip rides this ledger-update PR, per the audit's own disposition). |
| (c) | Pax wiring | OWED | promised-scorecard-2026-11.md §1 (short_term_rental gap-sheet verdict, Step 0 pass) |
| (d) | Onboarding + first-run | PROVEN | RE-GRADED 2026-12-16 — PR #1205 landed (squash 1882ca345, 2026-12-11); the ten registry_only onboarding walks PASS 5/5 steps each, run from main @1882ca345 with staging serving exactly that sha on both hosts (walks-1205-ten-verticals-2026-12-11.md; audit-pr1205-2026-12.md + delta). Re-grade record: bar-ledger-regrade-2026-12-16. |
| (e) | Support drills | OWED | promised-scorecard-2026-11.md §1 (short_term_rental gap-sheet verdict, Step 0 pass) |
| (f) | Liability / paper pass | PROVEN | promised-scorecard-2026-11.md §25 Entry 26 (paper confirmation record) |
| (g) | Claims | OWED | promised-scorecard-2026-11.md §1 (short_term_rental gap-sheet verdict, Step 0 pass) |
| (h) | Landing graduation eligibility | FOUNDER-GATED | promised-scorecard-2026-11.md §1 (short_term_rental gap-sheet verdict, Step 0 pass) |

### Mobile Home / Parks (`mobile_home`) — PARKED — PROVEN 3 · BUILT-UNPROVEN 0 · OWED 4 · FOUNDER-GATED 1

| Bar | Item | Status | Evidence pointer |
|---|---|---|---|
| (a) | Journey proof, in-repo | OWED | promised-scorecard-2026-11.md §1 (mobile_home gap-sheet verdict, Step 0 pass) |
| (b) | Code evidence at DECIDED (gradeable) | PROVEN | GRADED 2026-12-20 — PR #1516 (merge ffcc797a5) pins the six outstanding parked (b) desks as decided and gradeable for bar (b); its audit (audit-pr1516-2026-12-19.md, MERGEABLE WITH NOTES) determined the evidence supports PROVEN for this row: the vertical measures decided and gradeable through the bar's own specified measurement, credited through its own desk by the engine rule, with no FD1 reliance. → PROVEN (the flip rides this ledger-update PR, per the audit's own disposition). |
| (c) | Pax wiring | OWED | promised-scorecard-2026-11.md §1 (mobile_home gap-sheet verdict, Step 0 pass) |
| (d) | Onboarding + first-run | PROVEN | RE-GRADED 2026-12-16 — PR #1205 landed (squash 1882ca345, 2026-12-11); the ten registry_only onboarding walks PASS 5/5 steps each, run from main @1882ca345 with staging serving exactly that sha on both hosts (walks-1205-ten-verticals-2026-12-11.md; audit-pr1205-2026-12.md + delta). Re-grade record: bar-ledger-regrade-2026-12-16. |
| (e) | Support drills | OWED | promised-scorecard-2026-11.md §1 (mobile_home gap-sheet verdict, Step 0 pass) |
| (f) | Liability / paper pass | PROVEN | promised-scorecard-2026-11.md §25 Entry 24 (paper confirmation record) |
| (g) | Claims | OWED | promised-scorecard-2026-11.md §1 (mobile_home gap-sheet verdict, Step 0 pass) |
| (h) | Landing graduation eligibility | FOUNDER-GATED | promised-scorecard-2026-11.md §1 (mobile_home gap-sheet verdict, Step 0 pass) |

### Creative Finance (`creative_finance`) — PARKED — PROVEN 3 · BUILT-UNPROVEN 1 · OWED 3 · FOUNDER-GATED 1

| Bar | Item | Status | Evidence pointer |
|---|---|---|---|
| (a) | Journey proof, in-repo | OWED | promised-scorecard-2026-11.md §1 (creative_finance gap-sheet verdict, Step 0 pass) |
| (b) | Code evidence at DECIDED (gradeable) | PROVEN | GRADED 2026-12-20 — PR #1516 (merge ffcc797a5) pins the six outstanding parked (b) desks as decided and gradeable for bar (b); its audit (audit-pr1516-2026-12-19.md, MERGEABLE WITH NOTES) determined the evidence supports PROVEN for this row: the vertical measures decided and gradeable through the bar's own specified measurement, credited through its own desk by the engine rule, with no FD1 reliance. → PROVEN (the flip rides this ledger-update PR, per the audit's own disposition). |
| (c) | Pax wiring | BUILT-UNPROVEN | promised-scorecard-2026-11.md §1 (creative_finance gap-sheet verdict, Step 0 pass) |
| (d) | Onboarding + first-run | PROVEN | RE-GRADED 2026-12-16 — PR #1205 landed (squash 1882ca345, 2026-12-11); the ten registry_only onboarding walks PASS 5/5 steps each, run from main @1882ca345 with staging serving exactly that sha on both hosts (walks-1205-ten-verticals-2026-12-11.md; audit-pr1205-2026-12.md + delta). Re-grade record: bar-ledger-regrade-2026-12-16. |
| (e) | Support drills | OWED | promised-scorecard-2026-11.md §1 (creative_finance gap-sheet verdict, Step 0 pass) |
| (f) | Liability / paper pass | PROVEN | promised-scorecard-2026-11.md §25 Entry 1 (paper re-pass #2 + rider placement) |
| (g) | Claims | OWED | promised-scorecard-2026-11.md §1 (creative_finance gap-sheet verdict, Step 0 pass) |
| (h) | Landing graduation eligibility | FOUNDER-GATED | promised-scorecard-2026-11.md §1 (creative_finance gap-sheet verdict, Step 0 pass) |

### Agent-Investor (`agent_investor`) — PARKED — PROVEN 4 · BUILT-UNPROVEN 1 · OWED 2 · FOUNDER-GATED 1

| Bar | Item | Status | Evidence pointer |
|---|---|---|---|
| (a) | Journey proof, in-repo | PROVEN | promised-scorecard-2026-11.md §25 Entry 14 (PR #958; docs/evidence/2026-12-01/agent-investor-journey-walk.md) |
| (b) | Code evidence at DECIDED (gradeable) | PROVEN | GRADED 2026-12-20 — PR #1516 (merge ffcc797a5) pins the six outstanding parked (b) desks as decided and gradeable for bar (b); its audit (audit-pr1516-2026-12-19.md, MERGEABLE WITH NOTES) determined the evidence supports PROVEN for this row: the vertical measures decided and gradeable through the bar's own specified measurement, credited through its own desk by the engine rule, with no FD1 reliance. → PROVEN (the flip rides this ledger-update PR, per the audit's own disposition). |
| (c) | Pax wiring | BUILT-UNPROVEN | promised-scorecard-2026-11.md §1 (agent_investor gap-sheet verdict, Step 0 pass) |
| (d) | Onboarding + first-run | PROVEN | RE-GRADED 2026-12-16 — PR #1205 landed (squash 1882ca345, 2026-12-11); the ten registry_only onboarding walks PASS 5/5 steps each, run from main @1882ca345 with staging serving exactly that sha on both hosts (walks-1205-ten-verticals-2026-12-11.md; audit-pr1205-2026-12.md + delta). Re-grade record: bar-ledger-regrade-2026-12-16. |
| (e) | Support drills | OWED | promised-scorecard-2026-11.md §1 (agent_investor gap-sheet verdict, Step 0 pass) |
| (f) | Liability / paper pass | PROVEN | promised-scorecard-2026-11.md §25 Entry 21 (paper re-pass + rider placement) |
| (g) | Claims | OWED | promised-scorecard-2026-11.md §1 (agent_investor gap-sheet verdict, Step 0 pass) |
| (h) | Landing graduation eligibility | FOUNDER-GATED | promised-scorecard-2026-11.md §1 (agent_investor gap-sheet verdict, Step 0 pass) |

### Hybrid (`hybrid`) — PARKED — PROVEN 2 · BUILT-UNPROVEN 0 · OWED 5 · FOUNDER-GATED 1

| Bar | Item | Status | Evidence pointer |
|---|---|---|---|
| (a) | Journey proof, in-repo | OWED | promised-scorecard-2026-11.md §1 (hybrid gap-sheet verdict, Step 0 pass) |
| (b) | Code evidence at DECIDED (gradeable) | PROVEN | promised-scorecard-2026-11.md §12 |
| (c) | Pax wiring | OWED | promised-scorecard-2026-11.md §1 (hybrid gap-sheet verdict, Step 0 pass) |
| (d) | Onboarding + first-run | PROVEN | RE-GRADED 2026-12-16 — PR #1205 landed (squash 1882ca345, 2026-12-11); the ten registry_only onboarding walks PASS 5/5 steps each, run from main @1882ca345 with staging serving exactly that sha on both hosts (walks-1205-ten-verticals-2026-12-11.md; audit-pr1205-2026-12.md + delta). Re-grade record: bar-ledger-regrade-2026-12-16. |
| (e) | Support drills | OWED | promised-scorecard-2026-11.md §1 (hybrid gap-sheet verdict, Step 0 pass) |
| (f) | Liability / paper pass | OWED | promised-scorecard-2026-11.md §1 (hybrid gap-sheet verdict, Step 0 pass) |
| (g) | Claims | OWED | promised-scorecard-2026-11.md §1 (hybrid gap-sheet verdict, Step 0 pass) |
| (h) | Landing graduation eligibility | FOUNDER-GATED | promised-scorecard-2026-11.md §1 (hybrid gap-sheet verdict, Step 0 pass) |

## Founder-gated items (14) — the single founder action for each

Each item below cannot clear on fleet work alone. The action named is the one act or decision the founder (Tom) must take; where the item is also blocked on fleet-proven items, those are named so the act is not mistaken for the only remaining work.

### In the launch queue (4)

| Item | Founder action required | Also blocked on (fleet proof) |
|---|---|---|
| Note investor (h) — Landing graduation eligibility | Make the promotion call for Note investor: move it from the landing page's expanding (names-only) section into the advertised offer, or set the standing promote-on-clearance rule that covers it. | Items (e), (f), (g) not yet PROVEN |
| Buy-and-Hold (h) — Landing graduation eligibility | Make the promotion call for Buy-and-Hold: move it from the landing page's expanding (names-only) section into the advertised offer, or set the standing promote-on-clearance rule that covers it. | Item (g) not yet PROVEN |
| P-6 — Dimension 5, Legal paper | Publish the legal paper: disposition the legal-paper findings (the F-1…F-7 set) and make the publication call for the Terms / Privacy / WISP paper, including the related founder/counsel acts (DBA, WISP, insurance). | — |
| P-11 — Dimension 10, Ads readiness itself | Take the ads-readiness founder acts: complete the Meta ads chain (ad-account verification and related setup) and decide whether conversion tracking is switched on. | — |

### Parked (10) — the (h) act is taken when the vertical's own post-launch release clears the bar

| Item | Founder action required | Also blocked on (fleet proof) |
|---|---|---|
| Fix-and-Flip (h) — Landing graduation eligibility | Make the promotion call for Fix-and-Flip: move it from the landing page's expanding (names-only) section into the advertised offer, or set the standing promote-on-clearance rule that covers it. | Items (e), (g) not yet PROVEN |
| Subdivider (h) — Landing graduation eligibility | Make the promotion call for Subdivider: move it from the landing page's expanding (names-only) section into the advertised offer, or set the standing promote-on-clearance rule that covers it. | Items (c), (e), (f), (g) not yet PROVEN |
| Developer (h) — Landing graduation eligibility | Make the promotion call for Developer: move it from the landing page's expanding (names-only) section into the advertised offer, or set the standing promote-on-clearance rule that covers it. | Items (c), (e), (g) not yet PROVEN |
| Multifamily (h) — Landing graduation eligibility | Make the promotion call for Multifamily: move it from the landing page's expanding (names-only) section into the advertised offer, or set the standing promote-on-clearance rule that covers it. | Items (a), (b), (c), (e), (g) not yet PROVEN |
| Commercial (h) — Landing graduation eligibility | Make the promotion call for Commercial: move it from the landing page's expanding (names-only) section into the advertised offer, or set the standing promote-on-clearance rule that covers it. | Items (b), (c), (e), (f), (g) not yet PROVEN |
| Short-Term Rental (h) — Landing graduation eligibility | Make the promotion call for Short-Term Rental: move it from the landing page's expanding (names-only) section into the advertised offer, or set the standing promote-on-clearance rule that covers it. | Items (b), (c), (e), (g) not yet PROVEN |
| Mobile Home / Parks (h) — Landing graduation eligibility | Make the promotion call for Mobile Home / Parks: move it from the landing page's expanding (names-only) section into the advertised offer, or set the standing promote-on-clearance rule that covers it. | Items (a), (b), (c), (e), (g) not yet PROVEN |
| Creative Finance (h) — Landing graduation eligibility | Make the promotion call for Creative Finance: move it from the landing page's expanding (names-only) section into the advertised offer, or set the standing promote-on-clearance rule that covers it. | Items (a), (b), (c), (e), (g) not yet PROVEN |
| Agent-Investor (h) — Landing graduation eligibility | Make the promotion call for Agent-Investor: move it from the landing page's expanding (names-only) section into the advertised offer, or set the standing promote-on-clearance rule that covers it. | Items (b), (c), (e), (g) not yet PROVEN |
| Hybrid (h) — Landing graduation eligibility | Make the promotion call for Hybrid: move it from the landing page's expanding (names-only) section into the advertised offer, or set the standing promote-on-clearance rule that covers it. | Items (a), (c), (e), (f), (g) not yet PROVEN |

## Reading rules

1. The denominator is 136 items (120 vertical + 16 platform). It changes only by a recorded amendment to the source scorecard.
2. An item changes status only when a later scorecard pass re-scores it against a record it actually read; this ledger is then re-transcribed.
3. Item (h) stays FOUNDER-GATED until the founder's promotion act for that vertical; it is not owed fleet work.
4. Evidence pointers name records only (scorecard sections, landed PRs, in-repo evidence records). They carry no account, customer, or credential detail.
5. Queue placement (`launch` / `parked`, per the 2026-12-08 scope amendment) is set by founder ruling, not by item status. A parked item keeps its status and evidence pointer verbatim; it returns to the active queue only as part of its vertical's post-launch release.
