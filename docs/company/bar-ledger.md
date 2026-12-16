Arithmetic: core five PROVEN 4+6+5+5+5 = 25 · BUILT-UNPROVEN 3+1+2+2+2 = 10 · OWED 0+0+0+0+0 = 0 · FOUNDER-GATED 5×1 = 5 (40 items). Platform 3/9/2/2 (16 items). Launch queue = 40 + 16 = **56 items: 28 PROVEN · 19 BUILT-UNPROVEN · 2 OWED · 7 FOUNDER-GATED** (28 + 19 + 2 + 7 = 56 ✓). Tallied programmatically from the per-item records in `bar-ledger.json`. At this amendment (re-grade 2026-12-16): # AcreOS Promised-Bar Ledger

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

## Totals

### Launch queue — core five verticals + platform (the launch denominator, from 2026-12-08)

| Scope | Items | PROVEN | BUILT-UNPROVEN | OWED | FOUNDER-GATED |
|---|---|---|---|---|---|
| Core five verticals × (a)–(h) | 40 | 25 | 10 | 0 | 5 |
| Platform P-1…P-16 | 16 | 3 | 9 | 2 | 2 |
| **Launch queue** | **56** | **28** | **19** | **2** | **7** |

Arithmetic: core five PROVEN 3+5+4+4+4 = 20 · BUILT-UNPROVEN 3+1+2+2+2 = 10 · OWED 1+1+1+1+1 = 5 · FOUNDER-GATED 5×1 = 5 (40 items). Platform 3/9/2/2 (16 items). Launch queue = 40 + 16 = **56 items: 23 PROVEN · 19 BUILT-UNPROVEN · 7 OWED · 7 FOUNDER-GATED** (23 + 19 + 7 + 7 = 56 ✓). Tallied programmatically from the per-item records in `bar-ledger.json`. At this amendment: **0 of the 5 launch verticals at PROMISED.**

### Parked — the other ten verticals (post-launch releases)

| Scope | Items | PROVEN | BUILT-UNPROVEN | OWED | FOUNDER-GATED |
|---|---|---|---|---|---|
| Ten parked verticals × (a)–(h) | 80 | 28 | 3 | 39 | 10 |
| **Parked total** | **80** | **28** | **3** | **39** | **10** |

Arithmetic: PROVEN 5+3+4+2+2+3+2+2+3+2 = 28 · BUILT-UNPROVEN 0+0+0+0+1+0+0+1+1+0 = 3 · OWED 2+4+3+5+4+4+5+4+3+5 = 39 · FOUNDER-GATED 10×1 = 10 (80 items; 28 + 3 + 39 + 10 = 80 ✓).

### Full program (historical record, Entry 47 — one item corrected 2026-12-08, three items corrected 2026-12-09, two re-graded 2026-12-11, twenty re-graded 2026-12-16)

| Scope | Items | PROVEN | BUILT-UNPROVEN | OWED | FOUNDER-GATED |
|---|---|---|---|---|---|
| 15 verticals × (a)–(h) | 120 | 53 | 13 | 39 | 15 |
| Platform P-1…P-16 | 16 | 3 | 9 | 2 | 2 |
| **Full program** | **136** | **56** | **22** | **41** | **17** |

Mechanical check: launch 56 + parked 80 = 136 ✓ · PROVEN 28 + 28 = 56 ✓ · BUILT-UNPROVEN 19 + 3 = 22 ✓ · OWED 2 + 39 = 41 ✓ · FOUNDER-GATED 7 + 10 = 17 ✓ — the counts in this file and in `bar-ledger.json` were tallied programmatically from the per-item records. They supersede the Entry 47 headline (PROVEN 40 · BUILT-UNPROVEN 30 · OWED 49 · FOUNDER-GATED 17) by the 2026-12-08 reconciliation of `residential_wholesaler` (e), the 2026-12-09 grading of three (f) items, the 2026-12-11 re-grade of `residential_wholesaler` (e) and `P-1`, and the 2026-12-16 re-grade of twenty (d)/(g) items.

Status key: **PROVEN** = bar item met with proof in hand · **BUILT-UNPROVEN** = substantial built/walked evidence exists, but the bar's proof form is not met · **OWED** = work not started / not on record · **FOUNDER-GATED** = cannot clear without the founder's act, even when the other items are met.

A vertical is PROMISED only at 7 PROVEN + its (h) founder act taken. At Entry 47: **0 of 15 verticals at PROMISED.**

## Launch queue — core-five vertical items (40)

### Note investor (`note_investor`) — PROVEN 4 · BUILT-UNPROVEN 3 · OWED 0 · FOUNDER-GATED 1

| Bar | Item | Status | Evidence pointer |
|---|---|---|---|
| (a) | Journey proof, in-repo | PROVEN | promised-scorecard-2026-11.md §7 (green harness re-walk record) |
| (b) | Code evidence at DECIDED (gradeable) | PROVEN | promised-scorecard-2026-11.md §11 (PR #645 landed) |
| (c) | Pax wiring | PROVEN | promised-scorecard-2026-11.md Entry 47 (Pax exercise record) |
| (d) | Onboarding + first-run | PROVEN | RE-GRADED 2026-12-16 — PR #1203 landed (merge 2c642924, 2026-12-11) at delta-audited head a811ed546 (MERGEABLE, zero defects; delta = walked head faec2dd + bring-current + the one-line tax checklist re-pin); all five onboarding walks PASS on staging (walks-bar-d-1203-1211-2026-12-11.md; tax re-run PASS 5/5, org 251, on main a70b823e44; Dec-7 runs 5/5 PASS, walk-bar-d-launch5-2026-12.md); merged tree carries the re-pinned spec (blob read at 2c642924). Re-grade record: bar-ledger-regrade-2026-12-16. |
| (e) | Support drills | BUILT-UNPROVEN | promised-scorecard-2026-11.md §1 (note_investor gap-sheet verdict, Step 0 pass) |
| (f) | Liability / paper pass | BUILT-UNPROVEN | promised-scorecard-2026-11.md §1 (note_investor gap-sheet verdict, Step 0 pass) |
| (g) | Claims | BUILT-UNPROVEN | RE-GRADED 2026-12-16 — PR #1234 landed (merge a70b823e, 2026-12-11; audit-pr1234-2026-12.md + delta): the bar-(g) claims pass is on record (140-file outward-copy walk; per-vertical determinations in docs/evidence/2026-12-08/claims-pass-*.md; four overclaims cured removal-only and pinned on rendered/served surfaces, mutations M1–M7 red on reintroduction). The pass's own determination is that (g) does NOT pass for this vertical — the proof form (every outward claim traces to a register line proven by (a)–(f)) is not met: register granularity, remaining catalogued overclaims, founder calls outstanding. OWED no longer describes the row → BUILT-UNPROVEN. Re-grade record: bar-ledger-regrade-2026-12-16. |
| (h) | Landing graduation eligibility | FOUNDER-GATED | promised-scorecard-2026-11.md §1 (note_investor gap-sheet verdict, Step 0 pass) |

### Tax lien / deed (`tax_lien_deed`) — PROVEN 6 · BUILT-UNPROVEN 1 · OWED 0 · FOUNDER-GATED 1

| Bar | Item | Status | Evidence pointer |
|---|---|---|---|
| (a) | Journey proof, in-repo | PROVEN | promised-scorecard-2026-11.md §14 (PR #736 T1 re-walk landed) |
| (b) | Code evidence at DECIDED (gradeable) | PROVEN | promised-scorecard-2026-11.md §8 (PR #647 landed) |
| (c) | Pax wiring | PROVEN | promised-scorecard-2026-11.md §6 (PR #694 landed) |
| (d) | Onboarding + first-run | PROVEN | RE-GRADED 2026-12-16 — PR #1203 landed (merge 2c642924, 2026-12-11) at delta-audited head a811ed546 (MERGEABLE, zero defects; delta = walked head faec2dd + bring-current + the one-line tax checklist re-pin); all five onboarding walks PASS on staging (walks-bar-d-1203-1211-2026-12-11.md; tax re-run PASS 5/5, org 251, on main a70b823e44; Dec-7 runs 5/5 PASS, walk-bar-d-launch5-2026-12.md); merged tree carries the re-pinned spec (blob read at 2c642924). Re-grade record: bar-ledger-regrade-2026-12-16. |
| (e) | Support drills | PROVEN | promised-scorecard-2026-11.md §20 (PR #816 landed) |
| (f) | Liability / paper pass | PROVEN | promised-scorecard-2026-11.md §9 (paper re-pass record) |
| (g) | Claims | BUILT-UNPROVEN | RE-GRADED 2026-12-16 — PR #1234 landed (merge a70b823e, 2026-12-11; audit-pr1234-2026-12.md + delta): the bar-(g) claims pass is on record (140-file outward-copy walk; per-vertical determinations in docs/evidence/2026-12-08/claims-pass-*.md; four overclaims cured removal-only and pinned on rendered/served surfaces, mutations M1–M7 red on reintroduction). The pass's own determination is that (g) does NOT pass for this vertical — the proof form (every outward claim traces to a register line proven by (a)–(f)) is not met: register granularity, remaining catalogued overclaims, founder calls outstanding. OWED no longer describes the row → BUILT-UNPROVEN. Re-grade record: bar-ledger-regrade-2026-12-16. |
| (h) | Landing graduation eligibility | FOUNDER-GATED | promised-scorecard-2026-11.md §1 (tax_lien_deed gap-sheet verdict, Step 0 pass) |

### Wholesale (`residential_wholesaler`) — PROVEN 5 · BUILT-UNPROVEN 2 · OWED 0 · FOUNDER-GATED 1

| Bar | Item | Status | Evidence pointer |
|---|---|---|---|
| (a) | Journey proof, in-repo | PROVEN | promised-scorecard-2026-11.md §25 Entry 45 (PR #1014; docs/evidence/2026-12-03/wholesale-journey-walk.md) |
| (b) | Code evidence at DECIDED (gradeable) | PROVEN | promised-scorecard-2026-11.md §1 (residential_wholesaler gap-sheet verdict, Step 0 pass) |
| (c) | Pax wiring | PROVEN | promised-scorecard-2026-11.md §25 Entry 37 (Pax exercise record) |
| (d) | Onboarding + first-run | PROVEN | RE-GRADED 2026-12-16 — PR #1203 landed (merge 2c642924, 2026-12-11) at delta-audited head a811ed546 (MERGEABLE, zero defects; delta = walked head faec2dd + bring-current + the one-line tax checklist re-pin); all five onboarding walks PASS on staging (walks-bar-d-1203-1211-2026-12-11.md; tax re-run PASS 5/5, org 251, on main a70b823e44; Dec-7 runs 5/5 PASS, walk-bar-d-launch5-2026-12.md); merged tree carries the re-pinned spec (blob read at 2c642924). Re-grade record: bar-ledger-regrade-2026-12-16. |
| (e) | Support drills | PROVEN | RE-GRADED 2026-12-11 — the return condition stated in the 2026-12-08 reconciliation is discharged: PR #1240 (the fee-per-close surface — Drill 4's dashboard-average leg as founder-defined 2026-12-08) landed 2026-12-10 (merge 49041f470b) with its audit: audit-pr1240-2026-12.md found no PR-intrinsic defect (sole blocker was the pre-existing DEFECT-0273 main red), the 2026-12-09 re-verification confirmed that blocker gone on main and required no code re-audit if the composed delta stayed the audited 5 files — the landed delta is exactly those 5 files (+625/−0) and the merge commit's check-runs settled 35 success / 1 skipped / 0 failures (read first-hand via the GitHub API, 2026-12-11). Drills 1/2 PASS, drill 3 PASS via the WS-DEF-1 cure addendum (docs/evidence/2026-11-25/wholesale-support-drills-ws-def1-cure.md; PR #857 landed), drill 1's payout leg retracted by founder ruling 2026-12-08. |
| (f) | Liability / paper pass | BUILT-UNPROVEN | GRADED 2026-12-09 — bar-f evidence record docs/evidence/2026-12-08/bar-f/bar-f-residential_wholesaler.md + bar-f-summary.md (read at main 55b5a9c1c): regulated edges named, TOOL rails met in code, cures W-G4 (template legend, both writers + plain-text) and W-G2 (blast preliminary-rule warning) verified on main in tests/unit/acreosDocumentsCarryLegend.test.ts and tests/unit/blastComplianceAck.test.tsx. Not PROVEN: HIGH founder-first gaps W-G1 (unreviewed unrestricted state rules) and X-G1 (ToS §17 e-sign legal-effect claim) remain open, plus the Wholesale Terms rider (FI-3). Substantial built evidence exists but the bar's proof form is not met — BUILT-UNPROVEN, per the note_investor(f) precedent. |
| (g) | Claims | BUILT-UNPROVEN | RE-GRADED 2026-12-16 — PR #1234 landed (merge a70b823e, 2026-12-11; audit-pr1234-2026-12.md + delta): the bar-(g) claims pass is on record (140-file outward-copy walk; per-vertical determinations in docs/evidence/2026-12-08/claims-pass-*.md; four overclaims cured removal-only and pinned on rendered/served surfaces, mutations M1–M7 red on reintroduction). The pass's own determination is that (g) does NOT pass for this vertical — the proof form (every outward claim traces to a register line proven by (a)–(f)) is not met: register granularity, remaining catalogued overclaims, founder calls outstanding. OWED no longer describes the row → BUILT-UNPROVEN. Re-grade record: bar-ledger-regrade-2026-12-16. |
| (h) | Landing graduation eligibility | FOUNDER-GATED | promised-scorecard-2026-11.md §1 (residential_wholesaler gap-sheet verdict, Step 0 pass) |

### Buy-and-Hold (`buy_and_hold`) — PROVEN 5 · BUILT-UNPROVEN 2 · OWED 0 · FOUNDER-GATED 1

| Bar | Item | Status | Evidence pointer |
|---|---|---|---|
| (a) | Journey proof, in-repo | PROVEN | promised-scorecard-2026-11.md §25 Entry 40 (PR #1011; docs/evidence/2026-12-03/buy-and-hold-journey-walk.md) |
| (b) | Code evidence at DECIDED (gradeable) | PROVEN | promised-scorecard-2026-11.md §1 (buy_and_hold gap-sheet verdict, Step 0 pass) |
| (c) | Pax wiring | PROVEN | promised-scorecard-2026-11.md §20 (walk exercise legs) |
| (d) | Onboarding + first-run | PROVEN | RE-GRADED 2026-12-16 — PR #1203 landed (merge 2c642924, 2026-12-11) at delta-audited head a811ed546 (MERGEABLE, zero defects; delta = walked head faec2dd + bring-current + the one-line tax checklist re-pin); all five onboarding walks PASS on staging (walks-bar-d-1203-1211-2026-12-11.md; tax re-run PASS 5/5, org 251, on main a70b823e44; Dec-7 runs 5/5 PASS, walk-bar-d-launch5-2026-12.md); merged tree carries the re-pinned spec (blob read at 2c642924). Re-grade record: bar-ledger-regrade-2026-12-16. |
| (e) | Support drills | PROVEN | promised-scorecard-2026-11.md §20 (PR #808 landed) |
| (f) | Liability / paper pass | BUILT-UNPROVEN | GRADED 2026-12-09 — bar-f evidence record docs/evidence/2026-12-08/bar-f/bar-f-buy_and_hold.md + bar-f-summary.md (read at main 55b5a9c1c): regulated edges named, TOOL rails met in code (no platform money custody, FCRA records-only screening), cure B-G2 (lease packet ends with the document legend) verified on main in tests/unit/acreosDocumentsCarryLegend.test.ts. Not PROVEN: founder-first gaps B-G1 (ToS §8 FCRA vs the screening product), B-G3 (DPA omits tenants/applicants) and X-G1 (ToS §17) remain open, plus the Buy-and-Hold Terms rider (FI-5), DPA update (FI-8) and tenant-erasure verification. Substantial built evidence exists but the bar's proof form is not met — BUILT-UNPROVEN, per the note_investor(f) precedent. |
| (g) | Claims | BUILT-UNPROVEN | RE-GRADED 2026-12-16 — PR #1234 landed (merge a70b823e, 2026-12-11; audit-pr1234-2026-12.md + delta): the bar-(g) claims pass is on record (140-file outward-copy walk; per-vertical determinations in docs/evidence/2026-12-08/claims-pass-*.md; four overclaims cured removal-only and pinned on rendered/served surfaces, mutations M1–M7 red on reintroduction). The pass's own determination is that (g) does NOT pass for this vertical — the proof form (every outward claim traces to a register line proven by (a)–(f)) is not met: register granularity, remaining catalogued overclaims, founder calls outstanding. OWED no longer describes the row → BUILT-UNPROVEN. Re-grade record: bar-ledger-regrade-2026-12-16. |
| (h) | Landing graduation eligibility | FOUNDER-GATED | promised-scorecard-2026-11.md §1 (buy_and_hold gap-sheet verdict, Step 0 pass) |

### Land (`land_flipper`) — PROVEN 5 · BUILT-UNPROVEN 2 · OWED 0 · FOUNDER-GATED 1

| Bar | Item | Status | Evidence pointer |
|---|---|---|---|
| (a) | Journey proof, in-repo | PROVEN | promised-scorecard-2026-11.md §25 Entry 5 (PR #943; docs/evidence/2026-11-26/land-journey-walk.md) |
| (b) | Code evidence at DECIDED (gradeable) | PROVEN | promised-scorecard-2026-11.md §1 (land_flipper gap-sheet verdict, Step 0 pass) |
| (c) | Pax wiring | PROVEN | promised-scorecard-2026-11.md §19 (walk exercise leg) |
| (d) | Onboarding + first-run | PROVEN | RE-GRADED 2026-12-16 — PR #1203 landed (merge 2c642924, 2026-12-11) at delta-audited head a811ed546 (MERGEABLE, zero defects; delta = walked head faec2dd + bring-current + the one-line tax checklist re-pin); all five onboarding walks PASS on staging (walks-bar-d-1203-1211-2026-12-11.md; tax re-run PASS 5/5, org 251, on main a70b823e44; Dec-7 runs 5/5 PASS, walk-bar-d-launch5-2026-12.md); merged tree carries the re-pinned spec (blob read at 2c642924). Re-grade record: bar-ledger-regrade-2026-12-16. |
| (e) | Support drills | PROVEN | promised-scorecard-2026-11.md §21 (PR #838 landed) |
| (f) | Liability / paper pass | BUILT-UNPROVEN | GRADED 2026-12-09 — bar-f evidence record docs/evidence/2026-12-08/bar-f/bar-f-land_flipper.md + bar-f-summary.md (read at main 55b5a9c1c): regulated edges named, TOOL rails met in code, cures L-G1 (land-contract generator refuses wherever the disclosure registry names a contract-for-deed requirement) and W-G4 (template legend) verified on main in tests/unit/acreosDocumentsCarryLegend.test.ts. Not PROVEN: founder-first gap X-G1 (ToS §17 e-sign legal-effect claim) remains open, plus the Land Terms rider (FI-6). Substantial built evidence exists but the bar's proof form is not met — BUILT-UNPROVEN, per the note_investor(f) precedent. |
| (g) | Claims | BUILT-UNPROVEN | RE-GRADED 2026-12-16 — PR #1234 landed (merge a70b823e, 2026-12-11; audit-pr1234-2026-12.md + delta): the bar-(g) claims pass is on record (140-file outward-copy walk; per-vertical determinations in docs/evidence/2026-12-08/claims-pass-*.md; four overclaims cured removal-only and pinned on rendered/served surfaces, mutations M1–M7 red on reintroduction). The pass's own determination is that (g) does NOT pass for this vertical — the proof form (every outward claim traces to a register line proven by (a)–(f)) is not met: register granularity, remaining catalogued overclaims, founder calls outstanding. OWED no longer describes the row → BUILT-UNPROVEN. Re-grade record: bar-ledger-regrade-2026-12-16. |
| (h) | Landing graduation eligibility | FOUNDER-GATED | promised-scorecard-2026-11.md §1 (land_flipper gap-sheet verdict, Step 0 pass) |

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
| P-13 | Pax platform depth | OWED | promised-scorecard-2026-11.md §2 (platform gap-sheet verdict, Step 0 pass) |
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

### Multifamily (`multifamily`) — PARKED — PROVEN 2 · BUILT-UNPROVEN 0 · OWED 5 · FOUNDER-GATED 1

| Bar | Item | Status | Evidence pointer |
|---|---|---|---|
| (a) | Journey proof, in-repo | OWED | promised-scorecard-2026-11.md §1 (multifamily gap-sheet verdict, Step 0 pass) |
| (b) | Code evidence at DECIDED (gradeable) | OWED | promised-scorecard-2026-11.md §1 (multifamily gap-sheet verdict, Step 0 pass) |
| (c) | Pax wiring | OWED | promised-scorecard-2026-11.md §1 (multifamily gap-sheet verdict, Step 0 pass) |
| (d) | Onboarding + first-run | PROVEN | RE-GRADED 2026-12-16 — PR #1205 landed (squash 1882ca345, 2026-12-11); the ten registry_only onboarding walks PASS 5/5 steps each, run from main @1882ca345 with staging serving exactly that sha on both hosts (walks-1205-ten-verticals-2026-12-11.md; audit-pr1205-2026-12.md + delta). Re-grade record: bar-ledger-regrade-2026-12-16. |
| (e) | Support drills | OWED | promised-scorecard-2026-11.md §1 (multifamily gap-sheet verdict, Step 0 pass) |
| (f) | Liability / paper pass | PROVEN | promised-scorecard-2026-11.md §25 Entry 25 (paper confirmation record) |
| (g) | Claims | OWED | promised-scorecard-2026-11.md §1 (multifamily gap-sheet verdict, Step 0 pass) |
| (h) | Landing graduation eligibility | FOUNDER-GATED | promised-scorecard-2026-11.md §1 (multifamily gap-sheet verdict, Step 0 pass) |

### Commercial (`commercial`) — PARKED — PROVEN 2 · BUILT-UNPROVEN 1 · OWED 4 · FOUNDER-GATED 1

| Bar | Item | Status | Evidence pointer |
|---|---|---|---|
| (a) | Journey proof, in-repo | PROVEN | promised-scorecard-2026-11.md §25 Entry 10 (PR #952; docs/evidence/2026-12-01/commercial-journey-walk.md) |
| (b) | Code evidence at DECIDED (gradeable) | BUILT-UNPROVEN | promised-scorecard-2026-11.md §15 (PR #773 landed) |
| (c) | Pax wiring | OWED | promised-scorecard-2026-11.md §1 (commercial gap-sheet verdict, Step 0 pass) |
| (d) | Onboarding + first-run | PROVEN | RE-GRADED 2026-12-16 — PR #1205 landed (squash 1882ca345, 2026-12-11); the ten registry_only onboarding walks PASS 5/5 steps each, run from main @1882ca345 with staging serving exactly that sha on both hosts (walks-1205-ten-verticals-2026-12-11.md; audit-pr1205-2026-12.md + delta). Re-grade record: bar-ledger-regrade-2026-12-16. |
| (e) | Support drills | OWED | promised-scorecard-2026-11.md §1 (commercial gap-sheet verdict, Step 0 pass) |
| (f) | Liability / paper pass | OWED | promised-scorecard-2026-11.md §1 (commercial gap-sheet verdict, Step 0 pass) |
| (g) | Claims | OWED | promised-scorecard-2026-11.md §1 (commercial gap-sheet verdict, Step 0 pass) |
| (h) | Landing graduation eligibility | FOUNDER-GATED | promised-scorecard-2026-11.md §1 (commercial gap-sheet verdict, Step 0 pass) |

### Short-Term Rental (`short_term_rental`) — PARKED — PROVEN 3 · BUILT-UNPROVEN 0 · OWED 4 · FOUNDER-GATED 1

| Bar | Item | Status | Evidence pointer |
|---|---|---|---|
| (a) | Journey proof, in-repo | PROVEN | promised-scorecard-2026-11.md §25 Entry 33 (PR #980; docs/evidence/2026-12-01/short-term-rental-journey-walk.md) |
| (b) | Code evidence at DECIDED (gradeable) | OWED | promised-scorecard-2026-11.md §1 (short_term_rental gap-sheet verdict, Step 0 pass) |
| (c) | Pax wiring | OWED | promised-scorecard-2026-11.md §1 (short_term_rental gap-sheet verdict, Step 0 pass) |
| (d) | Onboarding + first-run | PROVEN | RE-GRADED 2026-12-16 — PR #1205 landed (squash 1882ca345, 2026-12-11); the ten registry_only onboarding walks PASS 5/5 steps each, run from main @1882ca345 with staging serving exactly that sha on both hosts (walks-1205-ten-verticals-2026-12-11.md; audit-pr1205-2026-12.md + delta). Re-grade record: bar-ledger-regrade-2026-12-16. |
| (e) | Support drills | OWED | promised-scorecard-2026-11.md §1 (short_term_rental gap-sheet verdict, Step 0 pass) |
| (f) | Liability / paper pass | PROVEN | promised-scorecard-2026-11.md §25 Entry 26 (paper confirmation record) |
| (g) | Claims | OWED | promised-scorecard-2026-11.md §1 (short_term_rental gap-sheet verdict, Step 0 pass) |
| (h) | Landing graduation eligibility | FOUNDER-GATED | promised-scorecard-2026-11.md §1 (short_term_rental gap-sheet verdict, Step 0 pass) |

### Mobile Home / Parks (`mobile_home`) — PARKED — PROVEN 2 · BUILT-UNPROVEN 0 · OWED 5 · FOUNDER-GATED 1

| Bar | Item | Status | Evidence pointer |
|---|---|---|---|
| (a) | Journey proof, in-repo | OWED | promised-scorecard-2026-11.md §1 (mobile_home gap-sheet verdict, Step 0 pass) |
| (b) | Code evidence at DECIDED (gradeable) | OWED | promised-scorecard-2026-11.md §1 (mobile_home gap-sheet verdict, Step 0 pass) |
| (c) | Pax wiring | OWED | promised-scorecard-2026-11.md §1 (mobile_home gap-sheet verdict, Step 0 pass) |
| (d) | Onboarding + first-run | PROVEN | RE-GRADED 2026-12-16 — PR #1205 landed (squash 1882ca345, 2026-12-11); the ten registry_only onboarding walks PASS 5/5 steps each, run from main @1882ca345 with staging serving exactly that sha on both hosts (walks-1205-ten-verticals-2026-12-11.md; audit-pr1205-2026-12.md + delta). Re-grade record: bar-ledger-regrade-2026-12-16. |
| (e) | Support drills | OWED | promised-scorecard-2026-11.md §1 (mobile_home gap-sheet verdict, Step 0 pass) |
| (f) | Liability / paper pass | PROVEN | promised-scorecard-2026-11.md §25 Entry 24 (paper confirmation record) |
| (g) | Claims | OWED | promised-scorecard-2026-11.md §1 (mobile_home gap-sheet verdict, Step 0 pass) |
| (h) | Landing graduation eligibility | FOUNDER-GATED | promised-scorecard-2026-11.md §1 (mobile_home gap-sheet verdict, Step 0 pass) |

### Creative Finance (`creative_finance`) — PARKED — PROVEN 2 · BUILT-UNPROVEN 1 · OWED 4 · FOUNDER-GATED 1

| Bar | Item | Status | Evidence pointer |
|---|---|---|---|
| (a) | Journey proof, in-repo | OWED | promised-scorecard-2026-11.md §1 (creative_finance gap-sheet verdict, Step 0 pass) |
| (b) | Code evidence at DECIDED (gradeable) | OWED | promised-scorecard-2026-11.md §1 (creative_finance gap-sheet verdict, Step 0 pass) |
| (c) | Pax wiring | BUILT-UNPROVEN | promised-scorecard-2026-11.md §1 (creative_finance gap-sheet verdict, Step 0 pass) |
| (d) | Onboarding + first-run | PROVEN | RE-GRADED 2026-12-16 — PR #1205 landed (squash 1882ca345, 2026-12-11); the ten registry_only onboarding walks PASS 5/5 steps each, run from main @1882ca345 with staging serving exactly that sha on both hosts (walks-1205-ten-verticals-2026-12-11.md; audit-pr1205-2026-12.md + delta). Re-grade record: bar-ledger-regrade-2026-12-16. |
| (e) | Support drills | OWED | promised-scorecard-2026-11.md §1 (creative_finance gap-sheet verdict, Step 0 pass) |
| (f) | Liability / paper pass | PROVEN | promised-scorecard-2026-11.md §25 Entry 1 (paper re-pass #2 + rider placement) |
| (g) | Claims | OWED | promised-scorecard-2026-11.md §1 (creative_finance gap-sheet verdict, Step 0 pass) |
| (h) | Landing graduation eligibility | FOUNDER-GATED | promised-scorecard-2026-11.md §1 (creative_finance gap-sheet verdict, Step 0 pass) |

### Agent-Investor (`agent_investor`) — PARKED — PROVEN 3 · BUILT-UNPROVEN 1 · OWED 3 · FOUNDER-GATED 1

| Bar | Item | Status | Evidence pointer |
|---|---|---|---|
| (a) | Journey proof, in-repo | PROVEN | promised-scorecard-2026-11.md §25 Entry 14 (PR #958; docs/evidence/2026-12-01/agent-investor-journey-walk.md) |
| (b) | Code evidence at DECIDED (gradeable) | OWED | promised-scorecard-2026-11.md §1 (agent_investor gap-sheet verdict, Step 0 pass) |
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

## Founder-gated items (17) — the single founder action for each

Each item below cannot clear on fleet work alone. The action named is the one act or decision the founder (Tom) must take; where the item is also blocked on fleet-proven items, those are named so the act is not mistaken for the only remaining work.

### In the launch queue (7)

| Item | Founder action required | Also blocked on (fleet proof) |
|---|---|---|
| Note investor (h) — Landing graduation eligibility | Make the promotion call for Note investor: move it from the landing page's expanding (names-only) section into the advertised offer, or set the standing promote-on-clearance rule that covers it. | Items (e), (f), (g) not yet PROVEN |
| Tax lien / deed (h) — Landing graduation eligibility | Make the promotion call for Tax lien / deed: move it from the landing page's expanding (names-only) section into the advertised offer, or set the standing promote-on-clearance rule that covers it. | Items (g) not yet PROVEN |
| Wholesale (h) — Landing graduation eligibility | Make the promotion call for Wholesale: move it from the landing page's expanding (names-only) section into the advertised offer, or set the standing promote-on-clearance rule that covers it. | Items (f), (g) not yet PROVEN |
| Buy-and-Hold (h) — Landing graduation eligibility | Make the promotion call for Buy-and-Hold: move it from the landing page's expanding (names-only) section into the advertised offer, or set the standing promote-on-clearance rule that covers it. | Items (f), (g) not yet PROVEN |
| Land (h) — Landing graduation eligibility | Make the promotion call for Land: move it from the landing page's expanding (names-only) section into the advertised offer, or set the standing promote-on-clearance rule that covers it. | Items (f), (g) not yet PROVEN |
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
