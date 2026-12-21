# step0-gap-sheets/_platform.md §§4 (Depth sections / 4.1 Pax platform depth) — verbatim excerpt

Desk publish 2026-12-20 for the RW-P3 spec-bytes ask on #1043 (7900267045). This file is lines 279-339 of the desk's step0-gap-sheets/_platform.md verbatim below the separator; the whole sheet is withheld because its other sections carry unrelated infra/security residuals. Name any other section and desk will publish that section the same way.

---

## §4 Depth sections (lane P2)

P2's **material corrections to its brief's premises**, found by reading: (1) the Go 1.26.11 bump is already merged (#622); (2) `web-push` is declared (`package.json:224`) — the tracker's RW-P4 "still absent" text is stale; (3) the Fly CI spike's workflow files are not in the `c12b6f64` tree (landed after #634 via #635/#637); (4) B-7, B-4 and N1 each have a published PR (#631, #629, #630), **none merged** at the last record.

### 4.1 Pax platform depth — **261–410**

Cross-cutting facts verified at `c12b6f64`: one universal registry (`server/ai/tools.ts:72`, 69 tools; `businessType` zero occurrences in registry/rails/support agent — RW-P12 Verdict 1); the support agent is a **second dispatch switch** (`executeSupportTool`, 91 cases) that any inventory must enumerate alongside `tools.ts` (CLAUDE.md law 3); eval substrate exists to build on (`evals/`, `eval.yml`, `tests/e2e-intelligent`, `tests/personas`). T-shirt → lane-hour conversion: S 3–5/1–2 · S–M 5–9/2–3 · M 8–12/3–4 · L 14–24/6–9.

| Item | State (condensed) | Build | Audit | Total |
|---|---|---|---|---|
| RW-P1 Whole-book exposure — **backbone only** | 69-tool registry = generic CRM + carried-note book; tax-certificate / assignment / syndication / rent-roll / parcel tools absent; no coverage-statement mechanism found (UNVERIFIED in code). Backbone = coverage-statement contract + registry-wide test + operation-layer scaffolding. **The seven per-vertical object families (28–56 build / 14–21 audit) are counted in the vertical sheets, not here.** | 6–10 | 2–4 | 8–14 |
| RW-P2 One memory | `buildUserScopedPromptAppendix` has **zero production callers** (`userContext.ts:8–16`); `paxMemoryTriggers` has no importer; `pax_memory`/`agentMemory` unification UNVERIFIED. The single wire-in is counted under S-11. "Learned" surface = client addition → bundle constraint. | 8–12 | 3–4 | 11–16 |
| RW-P3 Consent architecture | PX-3 narrow-only rails proven; grant cards / standing assignments / queued-work kill / shadow-mode offers not built (`rg "standing assignment"` = 0). FD5 stands — must not widen a stance. Founder-dependent only for waiver/terms text. | 14–24 | 6–9 | 20–33 |
| RW-P4 Push channel | `web-push` declared; VAPID routes exist (`routes-organization.ts:2072, 2087`); `push_subscriptions` declared (#621); org fan-out exists. VAPID provisioning on staging/prod and client subscription completion **UNVERIFIED**. Unprovisioned keys = Tom/ops residual. | 3–5 | 1–2 | 4–7 |
| RW-P5 Real morning brief | Composed brief **off by default** (`routes-today.ts:1042–1045`, env `PAX_COMPOSED_BRIEF`); fallback UNVERIFIED. Depends on RW-P4 and the eval harness. | 8–12 | 3–4 | 11–16 |
| RW-P6 Receipts census | No registry-pinned census of unattended paths; browse visits skip receipts in the legacy browser. New gate with per-member vacuity assertion + fixes. Expected-value risk +3–5 uncounted. | 8–12 | 3–4 | 11–16 |
| RW-P7 Research honesty + lawful research | Deal machine has a **dormant cross-tenant briefing defect** (tracker) — fix + org-filter-proof is the gating first slice; list builder to cleared sources only; N-4 pre-purchase. States UNVERIFIED in code by P2. | 14–22 | 6–9 | 20–31 |
| RW-P8 Public county watches | PX-7 browse watches exist; county-page watch + diff-and-speak-once not built. Depends on RW-P6. | 8–14 | 3–5 | 11–19 |
| RW-P9 Preparation completion | Payoff letter + lien release (N-14) not built; document-intelligence placeholder can render as extracted text (RW-D5). L9-DEF-1 is Land's, separate. | 8–12 | 3–4 | 11–16 |
| RW-P10 Asks that survive | Pending-action 24h TTL, expiry silent (RW-C5/C-15). | 3–5 | 1–2 | 4–7 |
| RW-P11 Support-role surface | Auto-resolution in `paxSupportResolver.ts`; thresholds `conservative 90 / balanced 70 / aggressive 60`, **default `balanced` → 70** (`:65–66`), billing forced ≥ 90; founder readout `routes-autopilot.ts:660–664`. Receipt-to-customer and reopen/appeal **UNVERIFIED**. Required under either rung of the posture call (`_founder-calls.md` A.4); prerequisite for the proof program's appeal-rate. | 5–9 | 2–3 | 7–12 |
| **RW-P12 un-gating slices S-1…S-13** (excl. optional S-8) | See table below. | 63–101 | 26–34 | **89–135** |
| **Pax proof program backbone** PP-1…PP-5 | See table below. | 39–65 | 15–23 | **54–88** |
| **Pax depth total** | | **187–303** | **74–107** | **261–410** (mid ≈ 335) |

Re-added at assembly: low 8+11+20+4+11+11+20+11+11+4+7+89+54 = 261; high 14+16+33+7+16+16+31+19+16+7+12+135+88 = 410. Reconciles.

**RW-P12 S-1…S-13** (source: `rw-p12-access-audit-2026-11.md` un-gating slice plan; W-01/W-03 move from founder-blocked to in-scope under this program's FD1 amendment):

| Slice | Covers | Build | Audit | Notes |
|---|---|---|---|---|
| S-1 Front-door opening | W-01, W-02 | 5–8 | 2–3 | `PRESENTED_CHOICE_META` to 15; Settings `businessType` control; `onboarding-v2.tsx:1057` hint. Client addition → bundle |
| S-2 Sidebar opening | W-04, W-05 | 5–8 | 2–3 | remove `businessTypeOnly` filtering; **rewrite 8 pinning suites to the new truth, do not delete**; five fixed doors + `PROTECTED_DOOR_ROUTES` kept |
| S-3 Pack opening | W-03, C-07 | 5–8 | 2–3 | catalog from registry; maturity display-only; decide `multiVerticalPnL` scoping |
| S-4 Deal-detail panels on deal data | W-06,07,09,10,11,12 | 8–14 | 3–5 | fix `settings.businessType` source first (zero writers); W-10 CMA needs ATTOM per-lookup cost answer (UNVERIFIED; possible founder spend input) |
| S-5 Commissions | W-08 | 2–3 | 1 | remove `NotFound` early return + sidebar gate; honest empty state |
| S-6 CMA server gate | W-13 | 2–3 | 1 | widen to `isResidentialBusinessType` |
| S-7 Late-fee per-lease routing | W-14 | 5–8 | 2–3 | money-adjacent; keep 409 fences until per-lease replacement lands |
| S-8 Dashboard widgets additive | W-15 | (4–6) | — | **dormant, no render site — NOT counted** |
| S-9 Registry fields | C-02,03,04,09,10 | 4–7 | 2 | one `BusinessTypeMeta` change, 5 derived maps; **`shared/business-types.ts` integrator-only** |
| S-10 Provisioning + seeding table-driven | C-05, C-06 | 18–27 | 7–8 | C-05 L (12–18/5) is the bar-item (d) "templates actually install" dependency for every vertical; C-06 M (6–9/2–3) |
| S-11 PaxVertical completion + wire-in | C-12 | 2–4 | 1 | 9 missing rows + the single `buildUserScopedPromptAppendix` call in `executive.ts` (RW-P2's wire-in, counted once here) |
| S-12 DD checklists table-ify | C-08 | 2–3 | 1 | dormant, no live caller; cheap |
| S-13 Single source for the 15-list | C-01 | 5–8 | 2–3 | `BusinessTypeId` single source; touches `shared/business-types.ts`/`schema.ts` — integrator-only |
| **Total excl. S-8** | | **63–101** | **26–34** | **89–135** |

Choke-point order to keep integrator-only files to one writer: **S-13 → S-9 → S-1/S-3 → S-2.** C-11 and C-13 have no slice.

**Pax proof program backbone** (authority: PAX LAUNCH STANDARD, tracker 524–529 — "proven, not asserted"; per-vertical drill sets are in the vertical sheets):

| # | Item | Build | Audit |
|---|---|---|---|
| PP-1 | Capability inventory — machine-readable registry over all 69 `tools.ts` tools + all 91 `executeSupportTool` cases + the memo's RW rows; test fails when a tool/case lacks a row, with per-member vacuity assertion and a `TOOL_SWITCHES` list | 8–12 | 3–4 |
| PP-2 | Accuracy eval harness — extend `evals/`: factual fidelity, refusal-at-fences, provenance, coverage-disclosure; seeded-staging mode; readiness-gate wiring; in-repo result records | 10–16 | 4–6 |
| PP-3 | Support-resolution drill runner — seeded scenario → Pax support path → resolution/escalation inside the ratified clock, receipts; measured error + appeal/reopen rates (needs RW-P11) | 10–16 | 4–6 |
| PP-4 | Platform drill list (memo §7, five drills: stop-on-reply [UNVERIFIED], two-book coverage, county-research honest split, document-placeholder path, paused-org zero-effects) | 5–10 | 2–3 |
| PP-5 | First full staging run + in-repo proof record, incl. first-run defect fixes | 6–11 | 2–4 |
| | **Subtotal** | **39–65** | **15–23** → **54–88** |

Current state: **no capability inventory artefact in the repo**; eval gate infrastructure exists (`evals/gate.ts`, `eval.yml`); no drill runner or measured error/appeal record. Pax proof is a **launch gate** and trails all other Pax items. PP-1/PP-2 do not wait on the posture call; PP-3 should.

