# Bar (g) "Claims" pass — Land (`land_flipper`)

**Basis.** A code reading at main `f9c64d1`. Nothing ran against staging or production. Population, method and registers
are in `claims-pass-population.md`. Statuses for (a)–(f) are from `docs/company/bar-ledger.md` (PR #1232 branch). They
were not re-scored. Land is the landing's "deepest" wedge, so most landing copy is a land claim.

## Bar rows this vertical's claims can lean on

| Bar | Ledger status | In-repo record |
|---|---|---|
| (a) Journey | PROVEN | `docs/evidence/2026-11-26/land-journey-walk.md` (LW) |
| (b) Code at DECIDED | PROVEN | ladder `vertical.land_flipper` `decided` (blind-offer decisions) |
| (c) Pax | PROVEN | scorecard §19 |
| (d) Onboarding | BUILT-UNPROVEN | — |
| (e) Support drills | PROVEN | `2026-11-24/land-support-drills.md` (LD) (+ 11-25 cure) |
| (f) Liability | **OWED** | read-only pass `2026-12-08/bar-f/bar-f-land_flipper.md`, not graded. Its L-G1 is now **stale**: the land-contract generator refuses Texas (`server/services/documents.ts:1148-1154`). |

**(f) is OWED.** The contract-for-deed and title/escrow claims are not yet substantiated. This pass does not decide (f).
Surfaced check: `FD1_CORE_ON_SURFACED_EVIDENCE = {}`, so the tier claim does not rest on `surfaced`.

## Claims

### Registered (`scripts/audit-public-claims.ts`)
| # | Claim | Status | Proof |
|---|---|---|---|
| L-R1 | "deepest in land"; "five federal data sources, free"; Land Credit Score "300–850"; "Bring your county list as a CSV"; buy-box "checked against them the moment it's stored"; "Generate a written offer in one tap" | SUBSTANTIATED at register level | Each has an anchor and a backing source in the CI truth engine. Coverage in practice is thin: LW:48 recorded 5 of 17 parcel facts filled. |

### Unregistered landing / onboarding / changelog
| # | Claim (surface) | Status | Proof / gap |
|---|---|---|---|
| L-1 | Comp engine "**Ranked by acreage band and recency. Confidence score on every result.**" (`landing/Features.tsx:23`) | OVERCLAIM → **CURED** | `server/services/comps.ts` sorts by distance (~:535) and carries only a `limitedData` flag, with no per-result confidence. The sentence is removed; pinned by `tests/unit/launchVerticalClaimsCured.test.tsx`. "Real comparable sales from county records" stays (Regrid assessor last-sale, `comps.ts:458-537`). No comp pull was walked (LW:49 priced at 35% × assessed value). |
| L-2 | "Wetlands, **easements**, access, soil, slope" (`Features.tsx:24`); "Flags wetlands, **easements**, access issues" and the sample row "Flagged — Easement on south boundary" (`landing/Agents.tsx`) | OVERCLAIM → **CURED** | The product says: "Easements are unknown until the deed and plat are read; no free map layer records them" (`server/services/landlockedCheck.ts` LANDLOCKED_CAVEATS). All three removed and pinned. |
| L-3 | Agents Analysis bullets "Pulls 10–20 comparables for any APN", "Suggests an offer band with confidence"; Communication "Books calls", "Tone-matches each seller"; sample "Confidence High · 87%" | OVERCLAIM (not cured) | The Pax comps tool needs a saved property with coordinates and defaults to 10 (`server/ai/tools.ts:3883-3902`). The blind-offer calculator has no confidence field. No call-booking or tone-matching code was found. The sample panels carry no illustrative label. A cure means rewording, removing bullets that hold a number (audited) or adding a label, so it is a founder call. |
| L-4 | "Mail platform: Multi-touch campaigns. Tracked. **A/B tested.**" (`Features.tsx:25`) | OVERCLAIM | Variants are CRUD only (`routes-campaigns.ts:1953-2060`), and nothing writes variant send/response counts. Removing "A/B tested." is a candidate cure, held for the founder with the other Features wording (see PR body). |
| L-5 | "E-sign + escrow: … **hand off to title**" (`Features.tsx`); changelog "Native e-signing … without … paying a third-party signing vendor" (`customer-changelog.json:178`) | OVERCLAIM + DEPENDS-ON-(f); conflicts with a standing ruling | `/api/title-orders` has no client caller (`routes-title-partners.ts`). The native ceremony (`routes-public-sign.ts`) is outward-claimed as a selling point, but the founder ruling "the e-sign ceremony is not ours to run" (`shared/governance/constitution.ts` rails.esign-ceremony-is-external) and bar-f X-G1 bear on it. Founder call. |
| L-6 | "SMS, email, **voicemail** in one thread" (`Features.tsx`) | OVERCLAIM | There is no inbound voice/voicemail webhook. `InboxTab.tsx:77` only has an icon. |
| L-7 | "Comps pulled, scored, and ranked overnight against the operator's buy-box" (`landing/Quotes.tsx:37`) | OVERCLAIM | The nightly deal machine (`overnightJobs.ts:78-89`) matches the org's own imported tax-sale listings to its buy box (`dealMachineFeedstock.ts`). It pulls no comps. |
| L-8 | Changelog "Acquisition Radar: A **continuous scan** across your active counties surfaces parcels matching your buy-box **the moment they appear**" (`customer-changelog.json:189`) | OVERCLAIM (false) | `startBackgroundScanner` / `scanParcelsForOrganization` have zero callers outside `server/services/acquisitionRadar.ts`. `/radar` and `/acquisition-radar` redirect away (`App.tsx:1064-1070`). This is a dated changelog entry, so it is a founder call. |
| L-9 | Changelog "Parcel lookups can now use free statewide cadastral sources for supported states" (`customer-changelog.json:78`) | OVERCLAIM (today) | All seeded statewide rows are `gated` (`server/services/openData/statewideSourceRegistry.ts:117-127`). LD:44 records "the statewide lookup gate serves 0 counties until dossiers clear". Changelog, so a founder call. |
| L-10 | Onboarding finish "Open a parcel on the Map, get a recommended blind offer, and hand it to Pax to draft — your first offer can be out the door in minutes" (`onboarding-verticals.json`, land_flipper) | OVERCLAIM (product defect) | The Map composer posts no comps (`client/src/pages/maps.tsx` ~312-317), so the calculator refuses at zero comps (`blindOfferCalculator.ts` ~366-371). LW walked the decision via the API, not the Map. A product fix (or a rewrite) is needed: founder/desk call. |
| L-11 | "Open a parcel on the map — soils, flood, wetlands & elevation light up from free public data" (`onboarding-checklist.json:11`) | partial | `computeParcelFacts.ts:104-130`. LW:48: wetlands/slope came back `lookup_failed`/`no_data`. |
| L-12 | Pricing/compare meta "automated due diligence" (`pricing.tsx:165`, `compare/*.tsx:14`) | partial | Diligence runs on request (`routes-due-diligence.ts:55,99`), not automatically. |

### /learn/land-flipping (served publicly; `scripts/audit-learn-pages.ts` checks only § citations)
| # | Claim | Status | Proof / gap |
|---|---|---|---|
| L-13 | **New Mexico** (`content/learn/land-flipping/new-mexico.json` valueProp): "pre-loads the New Mexico county assessor data for all 33 counties"; "surfaces the BLM master-title plat lookup as a parcel-detail check"; "real-estate-contract servicing workflow covers New Mexico's default-notice timelines and equitable-interest thresholds"; "Pax watches the OSE water-rights flag on each parcel record and prompts the seller-disclosure note"; "Recording-fee per-county schedules are baked into the closing worksheet" | **OVERCLAIM — four of five absent from code** | 8 NM county endpoints are seeded (`server/services/parcel.ts:1509-1725`), not 33. There is no master-title/BLM code. NM document config is generic (`stateDocumentConfig.ts:251-268`). The only OSE reference is a link in `shared/landData/parcelTruths.ts:70`. NM recording fees are a state default only. The paragraph needs replacing, not trimming: founder call. |
| L-14 | Texas: "closing-cost estimator carries Texas **transfer-tax** defaults with Harris and Travis county overrides"; "contract-for-deed documents are **generated** per state configuration" | OVERCLAIM | `shared/regulatory/transferTax.ts:323`: TX `none` ("Tex. Const. art. VIII § 29 bars one"). Harris/Travis are recording-fee overrides. Generation of a TX contract for deed is **refused** (`documents.ts:1148-1154`). The dispatch-block half is true. Texas FAQ "pulls … probate, code-violation … into a single normalized parcel record": no such ingest found. |
| L-15 | Arkansas / Florida: "live-verified statewide parcel layer — every county queryable" | OVERCLAIM | Both are `gated` (`statewideSourceRegistry.ts:118,123`). |
| L-16 | Arizona: "seeded county parcel coverage including Navajo and Cochise"; "autonomous weekly discovery job that self-verifies" | partial | Weekly discovery is real (`countyCoverageJobs.ts:30-38`). Cochise is seeded, Navajo is not (`parcel.ts` AZ seeds). |
| L-17 | All: "Land Credit Score recomputed nightly on every parcel" | OVERCLAIM | The daily job rescores only active properties whose score is more than 30 days old (`landCreditScoreRecalculation.ts:30,44-60`). |
| L-18 | All: seller-finance deals "usury-checked at creation" | SUBSTANTIATED in code | `routes-deals.ts:755-760,886`. Untraced at register level. |
| L-19 | Florida: "doc stamps on deeds **and notes**", "recording fees … with a Miami-Dade override" | partial | Deed stamps: `transferTax.ts:211`. No note stamps. The Miami-Dade override is on stamps, not recording fees. |

### Cross-cutting (affects land and every other vertical; outside the five-vertical cure scope)
- `client/index.html:100` (JSON-LD description) and `client/src/pages/landing.tsx:65` name **fix-and-flippers and
  subdividers** and "track rehabs". Both verticals are `registry_only` (FD1: not sold to strangers). No test pins it.
- Hero "Connect your own Twilio, SendGrid, Lob, and property-data accounts — **or run on ours**"
  (`landing/copy.ts:107`) and `onboarding-checklist.json:4` "Or keep running on ours". Counterparty SMS requires the org's
  own identity (`smsService.ts:406` `requireByoIdentity: true`), and counterparty email never fronts the platform identity
  (`emailService.ts` lane contract). "Run on ours" is true only for Lob house mail (purchased credits) and platform
  property data. The CI source paragraph (`audit-public-claims.ts` "AcreOS BYOK vault") says "for any channel", which is
  stale.

## Determination

**(g) does NOT pass against the record.** Land has the most outward copy and the most overclaims. What would make it pass:
1. **(f) PROVEN** (contract-for-deed, e-sign/title claims). Not decided here.
2. The /learn land pages rewritten to what the code does. New Mexico especially, and the TX/AR/FL claims in L-14 and L-15.
   `audit-learn-pages.ts` extended so a product claim without a § token is checked too (today it is structurally blind to them).
3. The changelog overclaims (L-8, L-9) and the remaining landing overclaims (L-3–L-7) decided by the founder.
4. The Map blind-offer path (L-10) fixed in product, or its copy changed.
5. (d) PROVEN.

**Cured in this change:** L-1 (comp ranking/confidence sentence), L-2 (all three "easement" claims).
