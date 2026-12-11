# Bar (g) "Claims" pass — Wholesale (`residential_wholesaler`)

**Basis.** A code reading at main `f9c64d1`. Nothing ran against staging or production. Population, method and registers
are in `claims-pass-population.md`. Statuses for (a)–(f) are from `docs/company/bar-ledger.md` (PR #1232 branch). They
were not re-scored.

## Bar rows this vertical's claims can lean on

| Bar | Ledger status | In-repo record |
|---|---|---|
| (a) Journey | PROVEN | `docs/evidence/2026-12-03/wholesale-journey-walk.md` (W12), `2026-11-05/wholesale-journey-walk.md` |
| (b) Code at DECIDED | PROVEN | ladder `vertical.residential_wholesaler` `decided` |
| (c) Pax | PROVEN | `2026-12-01/wholesale-pax-exercise.md`; W12:97,113 |
| (d) Onboarding | BUILT-UNPROVEN | — |
| (e) Support drills | PROVEN | `2026-11-24/wholesale-support-drills.md` (+ 11-25 cure) |
| (f) Liability | **OWED** | read-only pass `2026-12-08/bar-f/bar-f-residential_wholesaler.md`, not graded |

**(f) is OWED.** Every claim below that leans on a regulated edge, chiefly the state-rules content, is **not yet
substantiated**. This pass does not decide (f).

Surfaced check: `FD1_CORE_ON_SURFACED_EVIDENCE = {}`, so the tier claim does not rest on `surfaced`.

## Claims

| # | Claim (surface) | Status | Proof / gap |
|---|---|---|---|
| W-T | Residential wholesaler shown under "full workflow support" (`Positioning.tsx`) | SUBSTANTIATED (tier) | Ladder E1 decided. `shared/business-types.ts` records that the core lift walked "the scoped revenue loop only". |
| W-1 | "Load sample seller leads to see the pipeline work — intake, contract, **buyer blast**, assignment" (`client/src/data/onboarding-verticals-data.ts:89` → `/onboarding-verticals.json`) | OVERCLAIM → **CURED** | `buildWholesalerFixtures` (`server/services/onboarding/sampleSeeder.ts` ~600-623) seeds seller and buyer *leads*, an `under_contract` property and an `assignment`-type deal. It seeds no `buyer_blasts`, `buyer_profiles` or `contract_assignments` row (the fee lives only in the deal's note text). "buyer blast" is removed; pinned on the served asset by `tests/unit/launchVerticalClaimsCured.test.tsx`. Residual: "assignment" is shown as a deal stage, not an assignment record. No walk loads sample data (W12 :54, :62). |
| W-2 | "The Deals door runs your assignment pipeline — contract to buyer blast to assignment fee, with earnest money and **state rules** a click away" (same file :94) | DEPENDS-ON-(f) OWED; partial | Routes `App.tsx:918-926`. The surfaces live in the `businessTypeOnly` Wholesale module (`layout-sidebar.tsx:560-575`), not in Deals. "State rules" points at content bar-f ranks HIGH (W-G1): seeded `unrestricted` rows clear the gate with no warning (`scripts/migrate.mjs:1279-1284`, `routes-wholesaler-rules.ts:204-211`). The page carries a not-legal-advice banner (`wholesaler-state-rules.tsx:103-106`). Not cured: the claim's correctness turns on the (f) decision. |
| W-3 | Changelog "Your wholesale buy-box is saved as a new version every time you change it … so you can see what criteria a deal was measured against. A maximum-allowable-offer calculation sits alongside it on wholesale deals." (`customer-changelog.json:8-9`) | partial OVERCLAIM | Versioning is real (`routes-wholesale-buy-box.ts:39-66`; W12:64). But no deal or decision records *which* version it was measured against: triage is a live read (`buyBoxTriage.ts:95`). The MAO is a separate page keyed on a property (`/wholesale/underwrite`, `routes-wholesale-underwriting.ts`), not on deals (W12:68 walked the decision). This is a dated changelog line, so it is a founder call. |
| W-4 | "Move a signed contract into Deals — buyer blasts and assignment tracking light up" (`onboarding-checklist.json:83`) | minor overclaim | Those surfaces exist regardless of any deal. Nothing is triggered by moving a deal. |
| W-5 | Pax starter "Which of my deals clear my buy box?" (`personaVocabulary.ts:389`) | OVERCLAIM (plural) | `get_wholesale_triage` scores one `deal_id` (`tools.ts:352-355`; `wholesaleTools.ts:163-174`). "Which buyers match my newest deal?" (:400) is answerable (`tools.ts:367-371`; W12:113). |
| W-6 | "Find distressed homes and assign contracts to cash buyers" (`onboarding-v2.tsx:145`) | NOT A PRODUCT CLAIM | It describes the customer's activity. There is no sourcing (`routes-wholesale-buy-box.ts:10-12`). |
| W-7 | Wholesaler `notes.empty.subtitle` reuses the note-servicing sentence "Pax prepares each borrower payment reminder…" (`personaVocabulary.ts:350`) | wrong-vertical copy | Low reach (notes page only). |
| W-8 | Pax voice (`paxPersona.ts` `wholesaler`) | NO CAPABILITY CLAIM | Vocabulary only. |

## Determination

**(g) does NOT pass against the record.** What would make it pass:
1. **(f) PROVEN.** W-2's state-rules claim cannot be substantiated while W-G1 is open and (f) is OWED. This is not decided here.
2. (d) PROVEN, which the onboarding claims W-1, W-2 and W-4 lean on. A sample set that actually seeds a blast and an
   assignment record would let the original sentence return.
3. Founder calls on W-3 (changelog history) and the W-5 starter wording.
4. Register lines for the revenue-loop claims, citing W12.

**Cured in this change:** W-1 ("buyer blast" removed from the sample-data copy).
