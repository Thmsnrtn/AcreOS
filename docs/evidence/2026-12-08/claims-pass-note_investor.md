# Bar (g) "Claims" pass — Note investor (`note_investor`)

**Bar (g):** every outward claim traces to a claims-register line proven by (a)–(f), and no claim rests on `surfaced` evidence.

**Basis.** A code reading at main `f9c64d1`. Nothing ran against staging or production. Population, method and registers
are in `claims-pass-population.md`. Statuses for (a)–(f) are from `docs/company/bar-ledger.md` (launch rescope, PR #1232
branch). They were not re-scored.

## Bar rows this vertical's claims can lean on

| Bar | Ledger status | In-repo record |
|---|---|---|
| (a) Journey | PROVEN (desk-side) | The only in-repo walk is the FAIL record `docs/evidence/2026-11-22/notes-journey-walk.md`. The desk's 14/14 PASS re-walk is **not in the repo** (scorecard N1). |
| (b) Code at DECIDED | PROVEN | Ladder entry `vertical.note_investor` is `decided` (`shared/governance/evidenceLadder.ts`, verticalEntry). |
| (c) Pax | PROVEN | Desk record (Entry 47). |
| (d) Onboarding | BUILT-UNPROVEN | — |
| (e) Support drills | BUILT-UNPROVEN | `2026-11-23/notes-support-drills.md`, `2026-11-24/notes-support-drills-n9-def1-cure.md` |
| (f) Liability | BUILT-UNPROVEN | `2026-12-08/bar-f/bar-f-note_investor.md` |

Surfaced check: `FD1_CORE_ON_SURFACED_EVIDENCE = {}` (`tests/unit/verticalReadiness.test.ts:189`). The tier claim
(landing chip "full workflow support", `client/src/pages/landing/Positioning.tsx`) does **not** rest on `surfaced`.

## Claims

Statuses:
- **SUBSTANTIATED**: the claim has a register line and a proof.
- **UNTRACED**: true or mostly true in code, but no claims-register line covers it and no proven bar row exercises it.
- **OVERCLAIM**: says more than the code.
- **DEPENDS-ON-UNPROVEN**: the claim can only be proven by a bar row that is not PROVEN.

| # | Claim (surface) | Status | Proof / gap |
|---|---|---|---|
| N-T | Note investor shown under "Investor types with full workflow support" (`Positioning.tsx`, derived via `publicMaturityOf`) | SUBSTANTIATED (tier) | Register: ladder `vertical.note_investor` E1 decided; `publicClaims.ts`. The register line claims only "closes the canonical loop", not the workflow breadth the copy implies. |
| N-1 | "Your borrowers pay your Stripe account directly…" and "…your own Stripe Standard account…" (`/trust`, `client/src/data/trust-content-data.ts`) | SUBSTANTIATED | Register: `TRUST_LINES` in `scripts/audit-public-claims.ts`, plus ladder `money.custody` E1 (`tests/unit/moneyCustodyHardStop.test.ts`). `stripeConnect.ts:162` is `standard`. |
| N-2 | FAQ "originated and purchased notes each have their own import … carries the loan: balances, posted payments, borrower record" (`landing/FAQ.tsx:53`) | SUBSTANTIATED in code; (a) desk-side | Register: `audit-public-claims.ts` (anchor "originated and purchased notes each have their own import"). Code: `routes-import-export.ts:171`, `routes-note-tape.ts:65,93`. Walk: NW:15-18 (tape preview/commit PASS) in the in-repo record, even though that walk overall FAILed. |
| N-3 | "Note ledger: Auto-pay, receipts, late notices" (`landing/Features.tsx:29`) | OVERCLAIM (partial) | Autopay job `runScheduledJobs.ts:3224` is dormant without the Stripe key (`jobRegistry.ts:127-141`). Receipts go out only for processor payments, not hand-recorded ones (`portalPaymentPosting.ts:344-345`). Late notices are prepared and **wait for a tap** (`financeAgent.ts:415-444`). No register line. |
| N-4 | "Notes serviced on schedule: receipts generated, late payments flagged, borrower statements produced at month-end" (`landing/Quotes.tsx:57`) | UNTRACED / partial | The statements job runs on the 1st (`runScheduledJobs.ts:2056-2071`) but skips business-purpose loans (`periodicStatements/predicate.ts:90`). Every sample note is business-purpose (`sampleSeeder.ts:563-565`). Receipts carry the N-3 caveat. |
| N-5 | **"Watches title"** / **"Monitors title status across counties"** (`landing/Agents.tsx`) | OVERCLAIM → **CURED** | The only collateral watch is tax status where a county GIS maps it. "liens and probate nowhere" (`server/services/trust/collateralWatchService.ts` header). Both phrases are removed; pinned by `tests/unit/launchVerticalClaimsCured.test.tsx`. |
| N-6 | Agents Servicing sample panel "Payments collected $14,820 / Notes serviced 37 of 37 / Receipts sent 37" (`Agents.tsx` ~77-84, rendered ~166-183) | OVERCLAIM (unlabelled example) | It reads as real activity, with no "illustrative" label. Compare `DayInLife.tsx:47-48`, which labels its example. A copy cure would **add** a label, so it is listed as a founder call. |
| N-7 | "…closes the deal, and services the note after" (`landing/copy.ts:81`) and "prepares borrower reminders for your tap" (`copy.ts:183`) | UNTRACED (true) | `financeAgent.ts:27-31,425,443-444`. Ladder drill: NC:58-75. No register line. |
| N-8 | Onboarding: "AcreOS keeps the amortization schedule and each borrower's year-end interest totals…" / "keeps each note's amortization schedule and the delinquency ladder" (`client/src/lib/personaVocabulary.ts:345-353`) | UNTRACED (true); DEPENDS-ON-UNPROVEN (d) | `storage/noteRepo.ts:200-207`; `shared/notes/delinquency.ts:149-157`; NW:20,23. |
| N-9 | Onboarding "I service notes — Collect & service notes for others" (`onboarding-v2.tsx:181`); "Import the serviced book and set your fee & escrow handling — or load sample data first to see delinquency and escrow tracking" (`client/public/onboarding-verticals.json`, service override) | OVERCLAIM; DEPENDS-ON-UNPROVEN (d),(f) | The servicer fee is hard-coded 0 (`servicerRemittance.ts:149`). The remittance PDF is a stub (`:187-190`). There is no client caller of `/api/servicer/*`. Escrow analysis (`routes-notes.ts:3686`) has no UI caller. Sample notes carry no escrow. Servicing for others is also a regulated edge, so (f) applies. Not a removal-only cure: founder call. |
| N-10 | "Upload your existing notes — amortization schedules render automatically" (`onboarding-checklist.json:33`) | partial | Originated notes: yes. An acquired note without imported history shows "No schedule on file" (`note-detail.tsx:149`). |
| N-11 | Changelog: delinquency stages; tape provenance; `/portfolio-pnl` (`customer-changelog.json:13-14,35,210`) | UNTRACED (true) | `delinquency.ts:149`; `App.tsx:1159`; `routes.ts:1453`. |
| N-12 | /learn/note-investing (CA, FL, GA, OH, TX) valueProps: monthly Reg-Z statements with skip reasons, five-rung ladder, 30-day federal notice, own-processor portal, ACH autopay, payoff quotes with inputs, loss-mit case files | UNTRACED (mostly true); DEPENDS-ON-UNPROVEN (f) | `periodicStatements/index.ts:262`; `financeAgent.ts:149-153`; `borrowerNotices.ts:42,110-112`; `routes-borrower.ts:78`; `servicedNotePayoff.ts:146` (payoff: cure pinned by `notePayoffPaidThroughAccrual.test.ts`; the in-repo walk recorded the defect, NW:26,38-42, and there has been no re-walk). |
| N-13 | /learn (all 5): "usury checked against the 50-state table before a note can be created" | OVERCLAIM | The check runs only when a `propertyId` with a state is sent (`routes-finance.ts:289-303`). The CSV import (`importExport.ts:1527`) and `noteRepo` bypass it. A rewrite is needed (the content is per-state prose), so it is a founder call. |
| N-14 | /learn/note-investing/texas: "note creation is hard-blocked when … no ability-to-repay determination is on file" | OVERCLAIM | Creation succeeds as `pending`; what is blocked is activation (`routes-finance.ts:339-355`). Rewording is needed, so it is a founder call. |
| N-15 | /learn TX: contract-for-deed "dispatch-blocked until the statutory disclosure language is verified present" | SUBSTANTIATED in code (cured since bar-f) | `services/documents.ts:1148-1154` refuses TX; `routes-documents.ts:623-626` maps it to 422; `routes-doc-system.ts:1385-1396`. bar-f L-G1 is now stale. |
| N-16 | `server/services/onboarding.ts:806` "Connect Stripe to process payments for seller-financed notes" | NOT OUTWARD | Served by `POST /api/onboarding/tips` with no caller in `client/src`, so it is dead text. |
| N-17 | Pax voice (`server/services/paxPersona.ts` note_investor / note_servicer / note_originator) | NO CAPABILITY CLAIM | Vocabulary and domain only. |

## Determination

**(g) does NOT pass against the record.** What would make it pass:
1. The desk's (a) PASS re-walk record (`walk-notes-2026-11-23-2069ad7f`) placed in `docs/evidence/`. Until then every
   claim's (a) proof is desk-side.
2. Register lines for the servicing claims the landing and onboarding make. The ladder's one line ("closes the canonical
   loop") does not cover autopay, receipts, statements, the ladder or servicing for others. Add capability lines (or
   `audit-public-claims` anchors), each with its proof.
3. (d), (e) and (f) moved to PROVEN. N-8, N-9 and N-12 depend on them.
4. The founder calls below decided, and the N-3, N-6, N-9, N-13 and N-14 copy fixed accordingly.

**Cured in this change:** N-5 ("Watches title", "Monitors title status across counties").
