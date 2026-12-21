# P-13 Slice 1 — SPEC: Wire the Pax user-memory appendix into Pax prompts, correctly

- **Status:** SPEC ONLY (prove-before-build, decision 7). No code, no PR, no merge authorised by this document. A build may be dispatched only on a separate desk claim that cites this spec and its §9 acceptance gates.
- **Written:** 2026-12-07 (scoping seat dispatched by the coord-issue sweep, issue #1043).
- **Origin:** Cloud lane, issue #1043 comment `7502578984` — P-13 finding, explicitly "for scoping, not built."
- **Scorecard item:** P-13, Pax platform depth (`hidden_files/promised-scorecard-2026-11.md` §2, state OWED; basis per §2 as corrected by scorecard Entry 36 / `hidden_files/reverify-p14-p16-basis-2026-12.md`: capability-inventory clause stale — inventory exists — while "memory appendix has zero production callers; consent surface + proof program unbuilt" stands).
- **Bar source:** `files/promised-bar-2026-11.md` (the eight-item bar; this slice touches platform P-13, not any vertical's (a)–(h) directly) and `hidden_files/step0-gap-sheets/_platform.md` §4.1 (Pax platform depth, 261–410 h total; this slice is only the RW-P2 wire-in counted once under RW-P12 slice S-11, plus its personalization-consent precondition — see §5).

---

## 1. Premise — verified first-hand, not taken from the cloud lane

All reads below are this seat's, on current main `b80646c7078036560dd2d24d3d58058d8550f558` (authenticated GitHub helper, `gh.py` import; code search + contents API at that ref).

| # | Claim | Verdict | Proof |
|---|---|---|---|
| 1.1 | `buildUserScopedPromptAppendix` is defined at `server/services/pax/userContext.ts:281` (approx.; function in the file's "Prompt composition" section) and documented as injection "into every Pax prompt" | **CONFIRMED** | File read at main above: header says it "exposes `buildUserScopedPromptAppendix(userId)` for Pax to inject into every conversation's system prompt"; the header's own WIRE-IN block is marked "deferred — pax/executive.ts is FROZEN this wave" |
| 1.2 | It has zero production callers | **CONFIRMED** | Authenticated code search for `buildUserScopedPromptAppendix` returns exactly 4 files: `server/services/pax/userContext.ts` (definition), `shared/schema/pax-user-context.ts` (doc comment), `docs/internal/pax-context-wizard-integration-patch.md` (doc), `server/services/pax/userContext.test.ts` (test). `server/ai/executive.ts` is not among them. Matches the Dec 2 re-verification (`reverify-p14-p16-basis-2026-12.md`, P-13 basis check) |
| 1.3 | With no context row, a null user, or an opted-out user, it returns a `land_investing` default appendix | **CONFIRMED, in code** | `userContext.ts`: `DEFAULT_VERTICAL = "land_investing"`; `defaultAppendix()` delegates to `buildVerticalPromptAppendix({vertical: DEFAULT_VERTICAL, …})` with a `[USER CONTEXT — DEFAULT]` marker; `buildUserScopedPromptAppendix` returns `defaultAppendix()` when `!userId`, when `loadUserContext` returns null, and when `!ctx.optedInPersonalization`. A row with `vertical: null` also falls back: `ctx.vertical ?? DEFAULT_VERTICAL`. The fallback is two-deep: `verticalSystemPrompt.ts:buildVerticalPromptAppendix` → `personas.ts:getPersonaOrDefault`, which itself "falls open to land_investing when the vertical is missing or unknown" |
| 1.4 | Users enter this context through `/api/pax/context` | **CORRECTED** | No such route was found. The live capture surface is `server/routes-pax-context.ts`, mounted via `server/routes.ts`: `POST /api/onboarding/pax-context` (capture/upsert), `GET /api/onboarding/pax-context` (read own), `POST /api/onboarding/pax-context/opt-out`, `DELETE /api/onboarding/pax-context` (hard delete). User id is always taken from the authenticated session, never the body. The cloud comment's route name is wrong; its substance (captured context never reaches Pax) is right |
| 1.5 | Pax already builds a vertical prompt, so a naive append would double-source persona | **CONFIRMED** | See §3 — the live path is a *different* persona system from the one the appendix uses |
| 1.6 | The capture UI exists | **NOT PROVEN — treat as missing** | Code search for `PaxContextStep` hits only schema/docs/server files and `server/routes.ts`; no client component file was returned (the RW-P12 access audit, `hidden_files/rw-p12-access-audit-2026-11.md` C-12, likewise recorded "the onboarding step `PaxContextStep.tsx` does not exist as a file"). The build (§7) must verify the actual client capture/settings surface first-hand before assuming any consent UI exists |

**Conclusion:** the defect is real and the naive wire-in is a regression, for exactly the reason the cloud lane gave. This spec exists so the cure is not worse than the dead code.

---

## 2. What exists today (the three competing persona systems)

This is the concrete problem behind requirement (b). There are **three** vertical-voice systems, in three different taxonomies:

| System | Files | Taxonomy | Live? |
|---|---|---|---|
| **A. Live org persona (the one users actually get)** | `server/services/paxPersona.ts` — `paxVerticalContext(investorType)` + `getOrgInvestorType(orgId)` (via `contextProfileService.getProfile(orgId).investorType`); consumed by `server/ai/executive.ts` and `server/ai/supportAgent.ts` | `VERTICAL_CONTEXTS: Record<PaxVerticalContextKey, …>` — 10 keys (`wholesaler`, `note_investor`, `fix_and_flip`, `portfolio_builder`, `auction_hunter`, `developer`, `new_investor`, `note_servicer`, `note_originator`, `subdivider`), keyed off `shared/models/persona-mapping.ts` | **YES.** In `executive.ts`, both chat paths (`processChat` and `processChatStream`, duplicated composition) do `profile.systemPrompt + _verticalCtx + …` → `composePaxSystemPrompt(...)`. `paxVerticalContext` returns `""` for null/unknown — no land fallback. (`readerNoun()` in the same file *does* default to "Land Investor" — a letter/template helper, out of this slice's prompt scope but named in §8 risks) |
| **B. The dead user-context appendix (this slice's subject)** | `server/services/pax/userContext.ts` (`buildUserScopedPromptAppendix`) → `server/services/pax/verticalSystemPrompt.ts` (`buildVerticalPromptAppendix`) → `server/services/pax/personas.ts` (`PERSONAS`, `getPersonaOrDefault`) | `PAX_VERTICALS` in `shared/schema/pax-verticals.ts` — only **6** values: `land_investing`, `single_family_rentals`, `notes`, `multi_family`, `mobile_homes`, `wholesaling`. No tax, no fix-and-flip, no subdivider, no commercial, no creative-finance, no STR, no agent, no hybrid | **NO** — zero production callers (§1.2) |
| **C. Org business type (the platform's own taxonomy)** | `shared/business-types.ts` (`BusinessTypeId`, 15 verticals) + org `businessType` | 15 types | Yes, platform-wide (tailoring layer), but `businessType` occurs **zero times** in `server/ai/executive.ts` (verified this pass) — system A derives its type from `contextProfile`, not directly from C |

Data the appendix carries (table `pax_user_context`, `shared/schema/pax-user-context.ts`): one row per user — `vertical` (a system-B value, nullable), `experienceLevel` (`beginner|intermediate|expert`, nullable), `investmentGoals[]` (6-value enum), `geographicFocus` (free text, ≤200), `displayedName` (≤80), `optedInPersonalization` (bool, **default true**), timestamps. Everything except `vertical` is *personalization*, not persona: calibration tone, goals framing, name, geography. Only the `vertical` field competes with system A.

---

## 3. Design decision (b) — ONE persona source

**Ruling this spec makes (desk-level, reversible, no founder call needed — it changes no stance, price, or promise): system A (`server/services/paxPersona.ts`) is the sole source of vertical voice in every Pax prompt. System B contributes personalization only, and loses its voice.**

Concretely, the build must:

1. **Strip the vertical-voice section from the appendix.** `buildUserScopedPromptAppendix` must no longer emit `buildVerticalPromptAppendix`'s "## Vertical context — {label}" + `persona.systemPromptAppendix` + terminology-cues sections. What it may emit is only the non-voice remainder, re-based on system-B's existing pure helpers where they are voice-free:
   - experience calibration (`buildExperienceLevelTone`: beginner/intermediate/expert tone),
   - investment-goals framing (`buildGoalsFraming`),
   - personalization (address-as `displayedName`; `geographicFocus` defaulting).
   Whether this is done by adding a voice-free builder beside `buildVerticalPromptAppendix` or by composing those helpers directly in `userContext.ts` is the builder's choice — but `verticalSystemPrompt.ts`'s full-appendix path must end with **no production caller** either, or be explicitly retained test-only with that status in its header. Leaving two callable full-voice builders in the tree recreates this defect.
2. **Ignore the stored `vertical` for voice.** A `pax_user_context.vertical` value must never select, override, or supplement the org's system-A voice. (It may still be stored and shown back to the user in Settings as what they picked at onboarding; it just has no prompt effect. Reconciling the stored value with the org's type is a data-hygiene follow-up, §8 — not a slice-1 behaviour.)
3. **No taxonomy bridging in slice 1.** Do **not** build a `PAX_VERTICALS` (6) ↔ `PaxVerticalContextKey` (10) ↔ `BusinessTypeId` (15) mapping table to "complete" system B. That was RW-P12 S-11's original shape ("9 missing rows + the single call") and it is superseded by this spec: completing a second persona taxonomy is the opposite of one persona source. If a future slice wants the deep `personas.ts` content (its per-vertical `systemPromptAppendix` paragraphs are richer than system A's vocabulary notes), that is a *migration into system A* slice, specced on its own — not a wire-in.
4. **Both live chat paths, or neither.** `executive.ts` composes the prompt twice (`processChat`, `processChatStream`) with duplicated code. The appendix call must land in both, at the same composition point (after `_verticalCtx`, alongside the other per-user contexts such as `_prefCtx`/`_languageCtx`), or the slice does not ship. A pin must cover both paths (§6).
5. **Support path inventoried, not silently included.** `server/ai/supportAgent.ts` also builds a prompt with system A (`paxVerticalContext(getOrgInvestorType(org.id))`). Slice 1 does **not** wire the user appendix into the support agent: a support conversation's "user" is not unambiguously the context row's owner, and injecting one person's personalization into a support-resolution prompt is a separate consent question. The build record must state this exclusion explicitly so a later grep-based audit does not mistake it for an omission. (Founder/desk may overrule and include it — with the owner-identity question answered in the build record.)

---

## 4. Design decision (a) — no row / opt-out / no user ⇒ NO appendix

The current land-default behaviour is deleted, not re-pointed. Required truth table for the new `buildUserScopedPromptAppendix` (name/signature may change; behaviour may not):

| Case | Required output |
|---|---|
| `userId` is null (system / cron / anonymous surface) | `""` (empty). No default persona of any vertical, ever |
| No `pax_user_context` row for the user | `""` |
| Row exists, `optedInPersonalization === false` | `""` — opt-out means Pax behaves as though no context exists (the schema's own stated posture; today it is honoured in the breach by substituting land voice) |
| Row exists, opted in, but every personalization field is empty/null (e.g. only a `vertical` was captured) | `""` — voice comes from system A; there is nothing personal to add. In particular, a vertical-only row must produce **no** appendix |
| Row exists, opted in, ≥1 of experience / goals / name / geography present | Appendix containing **only** those personalization sections (§3.1), under the existing `[USER CONTEXT]` marker. No vertical label, no persona paragraph, no terminology cues |
| DB read fails / throws | `""`, error logged (the module's never-break-Pax posture is kept). Failure must fail toward the *base prompt*, never toward a default vertical. The caller in `executive.ts` must likewise treat an appendix error as `""`, consistent with the neighbouring fail-open context loaders |
| Stored `vertical` is an unknown/stale string | Irrelevant to output (voice is not read from it, §3.2); normalizers keep dropping unknown enum values at the read boundary as today |

Knock-on edits the build must include:
- `defaultAppendix()` and `DEFAULT_VERTICAL` are removed, or retained only if a *non-prompt* caller needs them (none is known — the build must grep and say so).
- `personas.ts:getPersonaOrDefault`'s land fall-open is **not** changed by this slice if other callers exist; the build must enumerate its callers and record them. If its only remaining caller was the appendix path, it becomes dead and is flagged for the dead-code lane, not silently deleted here.
- Header comments in `userContext.ts` and `shared/schema/pax-user-context.ts` that promise the land default ("we fall back to the land_investing default at prompt-build time", "buildUserScopedPromptAppendix returns the land_investing default") must be rewritten to the §4 truth table in the same PR — stale headers are how this defect survived.
- Existing tests that pin the land default (`server/services/pax/userContext.test.ts`, and any `verticalSystemPrompt.test.ts` expectations the change touches) are re-pinned to the new truth **and disclosed as re-pins in the PR body** — never quietly edited, never deleted to go green.

---

## 5. Requirement (c) — the consent surface P-13 names, and slice 1's share of it

**What P-13 actually names.** P-13 (§4.1 of `_platform.md`) is a 261–410 h bucket, not one feature. Its consent component is **RW-P3, Consent architecture (20–33 h in §4.1; size L in `files/pax-real-work-experience-2026-11.md` §7)**: per-capability grant cards stating in plain sentences what Pax *will do / will never do / will ask first*; standing assignments as inspectable verbatim contracts (scope, caps, expiry, revocation including queued-work kill); per-grant receipts; shadow-mode earned-expansion offers — all built on PX-3's rails, with FD5 unchanged (Pax-authored sends stay ask-before-sending). §4.1's current-state line is blunt: grant cards / standing assignments are **not built** (`rg "standing assignment"` = 0 at Step 0; re-verified still true as a *surface* in scorecard Entry 36).

**Slice 1 does NOT build RW-P3.** Building grant cards/standing assignments inside a memory wire-in slice would balloon it past reviewable size and entangle a prompt change with a delegation-contract change. Anyone who later describes slice 1 as "the P-13 consent surface" is overstating it.

**What slice 1 must build instead — the personalization-consent precondition.** A user's captured context may not flow into prompts until the user can see it, control it, and withdraw it, through a surface that actually exists. Minimum, all verified in the build (not assumed from route comments):

1. **See it.** A shipped client surface (Settings, per the GET route's stated purpose) renders the user's own stored context — vertical-as-picked, experience, goals, geography, displayed name — from `GET /api/onboarding/pax-context`. If no such surface exists today (§1.6), building the read side is in slice 1's scope; it is a small read-only addition and is subject to the bundle gate (§6).
2. **Withdraw it, with immediate prompt effect.** The existing opt-out (`POST …/opt-out`) and hard delete (`DELETE`) must be reachable from that same surface, and opt-out/delete must produce §4's `""` on the very next conversation — proven live (§6), not just unit-pinned. Opt-out keeps the row (re-enable restores it); delete removes it; the copy on the surface must say which is which.
3. **No silent default-true trap.** Today `optedInPersonalization` defaults **true** and the header rationalises it as "the user implicitly opts in by filling the form." That posture is tolerable only while the data goes nowhere. Once it reaches prompts, slice 1 requires one of: (i) the capture flow presents the personalization use plainly at capture time (what is stored, that Pax will use it, where to turn it off) — copy reviewed against the claims register, no new outward claim without a register line; or (ii) if that copy/consent step cannot be verified in the existing capture flow, the build **stops and escalates to the desk** rather than shipping prompt injection on an implicit consent. Changing the DB default to false is a founder-visible behaviour change and is **not** pre-authorised by this spec; option (i) is the expected path.
4. **AI-disclosure consistency.** The schema cites immutable §7 (AI disclosure) as the basis for the opt-out knob. The surface copy must not promise more than the system does (e.g. must not say "Pax forgets everything" for opt-out — learned memory in `pax_memory`/`agentMemory` is a *different* store, untouched by this slice; see §7 non-goals). Conflating the two stores in copy is a claims defect.
5. **Per-user isolation, restated as a gate.** The appendix is composed from and only from the calling user's row (existing posture). No org-wide or cross-user context enters through this path; org voice enters only through system A, keyed by org.

Founder-level items this section deliberately does **not** decide: FD5's meaning of "asking" / send promotion (RW-P3 §5.3 Q1), waiver/terms text for grant cards, CR-025 tier wording for what the consent surface may promise. Those stay Tom's, and slice 1 must not need any of them.

---

## 6. Requirement (d) — proof plan (the slice counts only when all of it is in hand)

Per Tom's definition of done: full green **and proven**, proof in hand, not asserted. The slice is **not** done at merge; it is done at the last leg below.

**Pre-build (already discharged by this spec, builder re-checks):**
- P1. Premise re-verified on the build's base main: caller search still returns no production caller; §4 truth table still matches the code being changed. If main has moved (e.g. someone wired it), the build stops — this spec is stale.

**Unit / pin tests (in the PR):**
- T1. The full §4 truth table, one test per row, including DB-error → `""` and vertical-only-row → `""`.
- T2. **No-land-leak pins:** for opted-in rows of every non-land flavour and for each empty/opt-out case, the appendix output contains no land-persona markers (assert absence of the land appendix's distinctive strings — e.g. its vertical label and terminology cues — not merely absence of the word "land").
- T3. **Composition pins for both `executive.ts` paths:** the composed system prompt for a seeded tax-type org and a notes-type org (a) contains system A's vertical block for that org, (b) contains the user's personalization sections when an opted-in row exists, (c) contains no system-B vertical section, and (d) is byte-identical in its appendix portion between `processChat` and `processChatStream`. Where full composition is impractical to unit-test, an extraction/seam plus a named limitation in the audit is acceptable — an unexamined second path is not.
- T4. Re-pinned legacy tests listed explicitly in the PR body (old expectation → new expectation → why), per §4.
- T5. A caller-count pin or equivalent guard so the appendix cannot silently return to zero callers or gain a second voice builder unnoticed (e.g. a test/grep gate asserting `executive.ts` references the builder and `verticalSystemPrompt`'s full-appendix builder has no production caller). Form is the builder's choice; existence is not optional.

**Gates (on the PR head, settled):**
- G1. Full `npm run check` chain — run whole, or every skipped leg named as an audit limitation (fleet rule). CI settled green on the exact head, check-runs endpoint as the source.
- G2. Bundle measurement if any client file changes (the §5.1 surface): customer bundle within ceiling, figures quoted from the build's own measurement.
- G3. Its **own** independent auditor's MERGEABLE verdict on the exact head (no cross-report borrowing), including first-hand re-reads of T2/T3 — the no-land-leak property is the slice's whole point and is not taken from the builder's word.
- G4. Claims/truth-engine legs green; any new customer-facing copy (§5.3) traces to a claims-register line or is copy that makes no capability claim.

**Live proof (post-merge, on staging, before the slice is reported done):**
- L1. Deploy/reconcile/census settled on the merge commit (three ground truths per fleet rule — unauthenticated GitHub reads, Fly, staging's served state — not the gh.py mirror alone).
- L2. **Seeded-org observation, three orgs:** (i) a tax-type org whose user has an opted-in context row → Pax response/prompt shows tax voice (system A) + the user's personalization, and no land vocabulary; (ii) a notes-type org, same shape; (iii) any org whose user opts out mid-test → next conversation's prompt carries no appendix. Prompt-level evidence (logged/inspected system prompt or a harness record) is required; "the reply sounded right" is not proof. Records filed in-repo or in `hidden_files/` with org ids, timestamps, and the deployed SHA.
- L3. The §5 surface exercised end-to-end once: view context → opt out → verify L2(iii) effect → re-enable → verify restoration.
- L4. Scorecard hygiene: the slice's landing updates P-13's basis text only in the one clause it discharges ("memory appendix has zero production callers" → wired, with proof pointer). **P-13 itself does not move state on this slice** — RW-P3, RW-P2's remaining memory unification, and the PP-1…PP-5 proof program are still owed, and the record must say so.

**Failure handling:** any red in T2/T3/L2 stops the slice. The fix is never "re-point the default at the org's vertical inside system B" — that reinstates two persona sources (§3) and fails this spec even if tests pass.

---

## 7. Requirement (e) — explicit non-goals

1. **No RW-P3 consent architecture** — no grant cards, standing assignments, shadow mode, queued-work kill, per-grant receipts (§5). Slice 1 builds only the personalization-consent precondition.
2. **No memory unification** — `pax_memory` vs `agentMemory` (the prompt's other memory read in `executive.ts`) is RW-P2's remaining bulk and is untouched; this slice wires *onboarding-captured user context* only, despite the shorthand "user-memory appendix" in the dispatch.
3. **No `paxMemoryTriggers` wiring** (outcome learning, 0 importers) — separate RW-P2 leg.
4. **No persona-content work** — no new verticals in any taxonomy, no deepening of `personas.ts` content, no migration of system-B content into system A (§3.3), no `BusinessTypeId` (15) completion.
5. **No support-agent injection** (§3.5), **no cron/system-surface injection** (§4 row 1 forbids it), no morning-brief or other prompt surfaces — `executive.ts` chat paths only. Other surfaces that compose Pax prompts must be *inventoried* in the build record if encountered, not wired.
6. **No FD5 change, no send behaviour, no tool/rail/limit changes.** Prompt text only, plus the §5 read/opt-out surface.
7. **No schema migration** is expected: no new columns are authorised by this spec. If the builder believes one is needed, that is a stop-and-escalate (migration numbering is claimed per-PR fleet-wide).
8. **No prod anything.** Staging proof only; prod deploy remains under Tom's standing hold.

## 8. Risks

- **R1 — Duplicated composition drift (`executive.ts`).** The two chat paths are copy-parallel; wiring one and not the other yields behaviour that differs by streaming flag — the worst kind of partial fix. Mitigation: §3.4 + T3(d).
- **R2 — The other land defaults nearby.** `paxPersona.ts:readerNoun()` defaults to "Land Investor" for letters/templates, and the base `profile.systemPrompt`s themselves default to land framing per `paxPersona.ts`'s header ("The base prompts default to 'Land Investor'"). Slice 1 fixes the appendix, not those; L2's evidence must not be misread as proving the whole prompt land-free for non-land orgs — system A's block is an *override appended to* a land-leaning base, a pre-existing condition this slice neither cures nor worsens. Named here so the auditor scores the right claim.
- **R3 — Stored-vertical confusion.** Users picked a system-B `vertical` at onboarding that may not match their org's system-A type (multi-org users: the row is per-*user*, the voice is per-*org* — the schema itself notes the row "stays" across org switches). §3.2 makes the stored value prompt-inert, which is safe, but the Settings surface (§5.1) showing a stale "vertical" the product no longer uses for voice could confuse; copy must present it as an onboarding answer, not a live setting — or the build proposes its removal from the surface, with the desk deciding.
- **R4 — Consent-by-default.** §5.3's implicit opt-in is the slice's largest non-code risk: wiring first and fixing consent later converts a dead-code embarrassment into a live privacy defect. Hence the stop-and-escalate, not a follow-up ticket.
- **R5 — Prompt-length / cost creep.** The appendix adds tokens to every turn of every opted-in conversation. Small (three short sections), but the build should state the measured appendix size for a maximal row; no caching/prefix assumptions may be made silently, since the appendix sits in the system prompt.
- **R6 — Test-suite false confidence.** Existing `userContext.test.ts` pins the *buggy* default; a builder who re-pins without the §6 disclosure discipline can make CI green while entrenching a wrong truth table. Mitigation: T4 + G3's first-hand re-read.
- **R7 — Frozen-path etiquette.** `executive.ts` was "FROZEN this wave" when system B was written; it is the live chat path and has since been edited (system A was wired into it). The build touches it deliberately and narrowly — appendix composition only, no refactor of neighbouring context loaders, however tempting; drive-by changes to `_prefCtx`/`_calibrationCtx`/etc. are out of scope and grounds for audit failure.
- **R8 — Taxonomy rot if §3 is ignored downstream.** `PAX_VERTICALS` (6) will keep diverging from the 15-type platform. This spec freezes that problem in place (voice-inert), it does not solve it; a future deprecation slice for system B's voice half remains owed and should be filed as P-13 inventory when this slice lands.

## 9. Acceptance summary (what "slice 1 done" means)

1. §4 truth table implemented and pinned (T1–T2), both chat paths wired identically (T3), regression guard in place (T5), legacy re-pins disclosed (T4).
2. One persona source in fact: no production prompt contains system-B voice; system A's block is the only vertical voice (§3, G3-verified).
3. Personalization consent surface exists, is reachable, and opt-out/delete take immediate prompt effect (§5, L3-proven).
4. Full gates green on the head (G1–G4), own auditor MERGEABLE, merged, post-merge deploy proof + three-org live observation in hand (L1–L2).
5. Record states plainly what remains of P-13 (RW-P3, memory unification, proof program) — slice 1 is a first slice, not P-13 done (L4).

**Sizing note (for the desk's dispatch decision, not a commitment):** §4.1 counts the bare wire-in inside S-11 at 2–4 build / 1 audit. This spec's added legs — voice stripping (§3.1), the §5 consent surface (client read side, §1.6-unproven), composition pins on two paths, and the L2/L3 live proof — put a realistic slice at roughly **8–14 build + 3–5 audit/proof lane-hours**. Still one PR-sized slice; not an S-11 drive-by.

---

*Sources read first-hand for this spec: issue #1043 comment 7502578984; main `b80646c7` contents of `server/services/pax/userContext.ts`, `server/services/pax/verticalSystemPrompt.ts`, `server/services/pax/personas.ts` (head/registry), `server/services/paxPersona.ts`, `server/ai/executive.ts` (composition sites, both paths), `server/ai/supportAgent.ts` (persona usage), `server/routes-pax-context.ts`, `shared/schema/pax-verticals.ts`, `shared/schema/pax-user-context.ts`; code-search caller censuses as tabled in §1; `promised-scorecard-2026-11.md` (P-13 line + Entry 36 correction), `files/promised-bar-2026-11.md`, `step0-gap-sheets/_platform.md` §4.1 (RW-P2/RW-P3/S-11/PP rows), `files/pax-real-work-experience-2026-11.md` §§5.1/7 (RW-P3 definition), `hidden_files/rw-p12-access-audit-2026-11.md` C-12, `hidden_files/reverify-p14-p16-basis-2026-12.md` P-13 basis check. Line numbers for `executive.ts` composition are given by function name rather than line, as the file is ~114k chars and its line offsets were not enumerated this pass — the builder must cite exact lines in the build record.*
