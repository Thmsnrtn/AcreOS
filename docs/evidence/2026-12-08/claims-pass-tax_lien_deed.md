# Bar (g) "Claims" pass — Tax lien / deed (`tax_lien_deed`)

**Basis.** A code reading at main `f9c64d1`. Nothing ran against staging or production. Population, method and registers
are in `claims-pass-population.md`. Statuses for (a)–(f) are from `docs/company/bar-ledger.md` (PR #1232 branch). They
were not re-scored.

## Bar rows this vertical's claims can lean on

| Bar | Ledger status | In-repo record |
|---|---|---|
| (a) Journey | PROVEN | `docs/evidence/2026-11-24/tax-journey-walk.md` (TW) |
| (b) Code at DECIDED | PROVEN | ladder `vertical.tax_lien_deed` `decided` (T6 lift 2026-11-20) |
| (c) Pax | PROVEN | TW:28 (`get_tax_certificates` PASS) |
| (d) Onboarding | BUILT-UNPROVEN | — |
| (e) Support drills | PROVEN | `2026-11-24/tax-support-drills.md` (TD) |
| (f) Liability | PROVEN | desk record (scorecard §9). No in-repo bar-f file for tax. |

Surfaced check: `FD1_CORE_ON_SURFACED_EVIDENCE = {}`, so the tier claim does **not** rest on `surfaced`. Note on a stale
comment: `shared/business-types.ts` (tax_lien_deed entry) still says the "CODE evidence still reaches only `surfaced`" and
that the vertical is named in that register. That stopped being true at the T6 lift. The comment is not outward copy, so it
is not graded, but it should be corrected.

## Claims

| # | Claim (surface) | Status | Proof / gap |
|---|---|---|---|
| T-T | Tax lien / deed shown under "full workflow support" (`Positioning.tsx` via `publicMaturityOf`) | SUBSTANTIATED (tier) | Ladder E1 decided; `publicClaims.ts`. The register line claims only the canonical loop. |
| T-1 | "every redemption window on one clock"; "auction worksheets, state rules, and quiet-title next steps are one click away" (`onboarding-verticals.json`, tax_lien_deed) | UNTRACED (true); DEPENDS-ON-UNPROVEN (d) | Routes `App.tsx:885,888,894,912`; nightly refresh `runScheduledJobs.ts:4619-4644`; TW:20-23. |
| T-2 | "Load sample data … then bring in your certificates" (same) | partial | There is no bulk certificate import: certificates come one at a time (`routes-tax-certificates.ts:449`) or from a won bid. The tax sample (`sampleTaxFixtures.ts`) was not used by the walk (TW:8). |
| T-3 | Changelog: "The redemption clock shows time remaining and the current redemption amount" (`customer-changelog.json:25`) | SUBSTANTIATED in code + (a)/(e) | `redemption-clock.tsx:80,86`; TW:23; TD:18-24. No register line, so UNTRACED at register level. |
| T-4 | Changelog: "the quiet-title step is surfaced on tax-delinquent **deals** so it isn't skipped" (same) | OVERCLAIM | Quiet title surfaces on the property panel (`PropertyTaxHistoryPanel.tsx:60`) and as spend gates (`landExit.ts:13-18`), not on Deals: `deals.tsx` and `DealNextAction.tsx` carry no quiet-title reference. This is a dated changelog entry, so editing history is a founder call. |
| T-5 | Checklist "Upload the county's delinquent roll as a CSV — **every certificate becomes a trackable lead**" (`client/src/data/onboarding-checklist-data.ts:309`) | OVERCLAIM | The step goes to `/leads?import=1`, which creates owner/parcel leads (`routes-leads.ts:1991`, source `tax_delinquent`), not certificates. A rewrite is needed (the step names an action), so it is a founder call. |
| T-6 | Checklist "Move a certificate into Deals — **the redemption clock and foreclosure timeline follow**" (`onboarding-checklist-data.ts:321`) | OVERCLAIM | Certificates link only to `propertyId` (`shared/schema/notes-vertical.ts:680`), never to a deal. No foreclosure timeline exists: the product says "AcreOS holds no cited per-state foreclosure timeline" (`NoteWorkoutAnalysisPanel.tsx:123`). Removing the clause leaves a step that still names a non-link, so a rewrite is needed (founder call). |
| T-7 | Pax starter "Which of my tax certificates redeem soonest?" (`personaVocabulary.ts:388`) | SUBSTANTIATED by (c) | Tool `tools.ts:198-199`, dispatched `:2438-2440`, sorted soonest-first (`taxCertificateTools.ts:135,146`); TW:28. |
| T-8 | Public county guide "Tax-sale calendar and delinquency lists" (`public-county-guide.tsx:145,163`) | SUBSTANTIATED (honest empty state) | `shared/landData/taxSaleSources.ts:27-61` holds 3 TN counties; empty-state copy at :163. |
| T-9 | Onboarding persona "Purchase tax liens and tax deeds at county auctions" (`onboarding-v2.tsx:151`) | NOT A PRODUCT CLAIM | It describes the customer's activity. |
| T-10 | Pax voice (`paxPersona.ts`, `auction_hunter`) | NO CAPABILITY CLAIM | Vocabulary only. |

## Determination

**(g) does NOT pass against the record.** This vertical is the closest of the five: (a), (b), (c), (e) and (f) are
PROVEN, and the tier claim does not rest on `surfaced`. What would make it pass:
1. Fix the T-5 and T-6 checklist copy and the T-4 changelog line (founder calls, below). These are the overclaims.
2. (d) to PROVEN. The onboarding claims T-1 and T-2 lean on it.
3. Register lines for the redemption-clock claims (T-1, T-3) in the ladder or `audit-public-claims`, citing TW/TD.

**Cured in this change:** none. Every tax overclaim needs a rewrite or a history edit, not a removal.
