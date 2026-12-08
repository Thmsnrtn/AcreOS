# Bar (g) "Claims" pass — Buy-and-Hold (`buy_and_hold`)

**Basis.** A code reading at main `f9c64d1`. Nothing ran against staging or production. Population, method and registers
are in `claims-pass-population.md`. Statuses for (a)–(f) are from `docs/company/bar-ledger.md` (PR #1232 branch). They
were not re-scored.

## Bar rows this vertical's claims can lean on

| Bar | Ledger status | In-repo record |
|---|---|---|
| (a) Journey | PROVEN | `docs/evidence/2026-12-03/buy-and-hold-journey-walk.md` (BW); `2026-11-03/buy-and-hold-release.md` |
| (b) Code at DECIDED | PROVEN | ladder `vertical.buy_and_hold` `decided` |
| (c) Pax | PROVEN | BW:234 (`get_rent_roll` PASS) |
| (d) Onboarding | BUILT-UNPROVEN | — |
| (e) Support drills | PROVEN | `2026-11-24/buy-hold-support-drills.md` (+ 11-25 cure) |
| (f) Liability | **OWED** | read-only pass `2026-12-08/bar-f/bar-f-buy_and_hold.md`, not graded |

**(f) is OWED.** Claims touching tenant screening, deposit law or leases are not yet substantiated. This pass does not
decide (f). Surfaced check: `FD1_CORE_ON_SURFACED_EVIDENCE = {}`, so the tier claim does not rest on `surfaced`.

## Claims

| # | Claim (surface) | Status | Proof / gap |
|---|---|---|---|
| B-T | Buy-and-hold rentals shown under "full workflow support" (`Positioning.tsx`) | SUBSTANTIATED (tier) | Ladder E1 decided. |
| B-1 | "…bring in your rent roll — tenants, leases, and charges import together" (`onboarding-verticals.json`, buy_and_hold) | partial; NOT WALKED | Route mounted (`routes.ts:2729`), called from `components/rentals/units-panel.tsx:1069`. The import **was not walked**: BW:395-397, "Rent-roll import as first-value path: NOT walked". It creates only the current-month charge, not charge history (`routes-rent-roll-import.ts` ~418-430). Both defects the 2026-12-08 harness rehearsal found are on main: bare `z.string()` lease dates (`routes-rent-roll-import.ts:78-79`), so an impossible date gives a 500 and start-after-end is accepted. This is a product defect, not a copy defect, so it is not cured by copy. |
| B-2 | "The rent roll is home base: every door, every lease, every charge — with maintenance and renewals tracked alongside" (same) | minor overclaim | Maintenance and renewals are sibling pages (`layout-sidebar.tsx:583-608`), not on `/rent-roll`, and were not walked. The rent roll and leases reads PASS (BW:214,234). |
| B-3 | Pax starters "What does my rent roll look like?" / "Who is behind on rent?" (`personaVocabulary.ts:392,403`) | SUBSTANTIATED by (c) | `tools.ts:262-263` → `buyHoldTools.ts:112,135-151`; BW:234. |
| B-4 | "…notes, and rentals under one roof" (`landing/copy.ts:198`) | SUBSTANTIATED (a) | BW; the Rentals module. No dedicated register line. |
| B-5 | "Build a long-term rental portfolio for passive income" (`onboarding-v2.tsx:133`) | tone, not a product claim | It describes the customer's goal. |
| B-6 | Deposit-return windows served as `/deposit-return-rules.json` and rendered on the rent roll as "the statutory window" with a computed deadline (`rent-roll.tsx` ~1675-1700) | DEPENDS-ON-(f) OWED | The section says "Preliminary — not attorney-reviewed" (~1698). There is no per-rule review field. The source says it needs attorney review per state (`shared/regulatory/depositReturnRules.ts:25`). This is a statement of law to customers, so it is an (f) item, not decided here. |
| B-7 | Tenant screening / FCRA | NO OUTWARD CLAIM FOUND | The only FCRA copy is skip-trace (`trust-content-data.ts`). bar-f B-G1 (ToS §8 vs the screening record) is (f) work. |
| B-8 | Landlord `notes.empty.subtitle` reuses the borrower-reminder sentence (`personaVocabulary.ts:353`) | wrong-vertical copy | Low reach. |
| B-9 | Pax voice (`paxPersona.ts` `portfolio_builder`) | NO CAPABILITY CLAIM | Vocabulary only. |

## Determination

**(g) does NOT pass against the record.** What would make it pass:
1. **(f) PROVEN.** B-6 states law and depends on it, and is not decided here.
2. **The rent-roll import walked and its two defects fixed** (the 2026-12-08 harness spec's staging run), then B-1 is
   re-checked. Until then the headline onboarding promise rests on an unwalked path with known defects.
3. (d) PROVEN, which B-1 and B-2 lean on.
4. Register lines for the rent-roll claims, citing BW.

**Cured in this change:** none. B-1's gap is a product defect plus an unwalked path; removing words would not make the
path proven.
