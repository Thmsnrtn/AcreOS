# Founder-ruled claim cures: items 19–26 of the bar (g) claims pass

**Ruling.** Tom, 2026-12-08, relayed by the cloud-lane parent session. Principle: public copy claims only what is proven.
The pass that surfaced these calls: `claims-pass-*.md` in this folder (PR #1234).

**Rules applied.** Removal or correction only. No new positive claim was added; the one ruled addition is the "Illustrative" label.
Each cure is pinned on its rendered or served surface by `tests/unit/founderRuledClaimCures.test.tsx`, then falsified.
**Not in scope:** item 27 (the Map blind-offer composer sends no comps). The parent session is building it.

## Cures

| # | Surface | Was | Now |
|---|---|---|---|
| 19 | `/learn/land-flipping/new-mexico` | 33-county pre-load, BLM master-title check, NM real-estate-contract (REC) servicing, Pax water-rights watch, per-county fees | 8 seeded counties named; the absent checks stated as not done; state recording-fee default |
| 19 | `/learn/land-flipping/texas` | "transfer-tax defaults with Harris/Travis overrides"; "contract-for-deed documents are generated"; FAQ "pulls … into a single normalized parcel record" | No transfer tax (Texas has none) plus Harris/Travis recording-fee overrides; the generator refuses and dispatch stays blocked; the lists import as CSV leads |
| 19 | `/learn/land-flipping/arkansas`, `florida` | "live-verified statewide parcel layer — every county" | The layer is seeded but gated, so no lookup uses it. FL: deed doc stamps with Miami-Dade's own rate. FL FAQ: no county recording-fee override |
| 19 | All land pages | "Land Credit Score recomputed nightly" | "Rescored by a daily job once a score is 30 days old" (`STALE_DAYS = 30`) |
| 19 | AZ | "including Navajo and Cochise" | The seven seeded counties (Navajo is not seeded) |
| 19 | Note pages (CA/FL/GA/OH/TX) | "usury … before a note can be created" | Checked when a note is created against a property with its state on file; CSV import not checked |
| 19 | TX note | "creation is hard-blocked when no ATR determination" | Saved as pending, never active |
| 19 | CA note | "RESPA escrow analysis on originated notes" (API only, no screen) | Removed |
| 19 | `scripts/audit-learn-pages.ts` | Checked only § tokens | **Pass 3**: every valueProp sentence, plus every sentence naming AcreOS/Pax, must be registered verbatim in `shared/governance/learnProductClaims.ts` with code proof (comment-stripped), or be a negation-bearing disclaimer. Stale entries fail. Vacuity floor: ≥40 sentences (58 today) |
| 20 | `/changelog` (served `customer-changelog.json`) | Radar "continuous scan"; "free statewide cadastral"; "quiet title on deals"; "criteria a deal was measured against … MAO on deals" | Corrected in place and kept in history, each marked "Corrected 2026-12-08" |
| 21 | Landing hero, checklist, `audit-public-claims.ts` claim and source | "— or run on ours" / "Or keep running on ours"; source said "any channel" | "Texts and email always send from your own accounts; mail and property data can also run on ours — mail on credits you buy, always under your own verified sender name." The source paragraph now describes `requireByoIdentity`, the counterparty email lane and the house-mail lane |
| 22 | `client/index.html` meta + JSON-LD, `landing.tsx` meta, `auth-page.tsx` meta, Quotes card | fix-and-flippers, subdividers, "track rehabs", "rehabs by property ID" | Launch verticals only |
| 23 | Landing Agents sample panels | Unlabelled example activity ($14,820, "37 of 37", "Confidence High · 87%") | An "Illustrative" label on every panel; the Confidence row is removed (no such field exists) |
| 24 | Agents capability list | "Pulls 10–20 comparables for any APN", "offer band with confidence", "Books calls. Handles objections.", "Tone-matches each seller" | "Pulls comparable sales for a saved parcel", "Suggests an offer band from the comps", "Drafts replies for your review."; tone-matching removed |
| 24 | Features / Quotes | "A/B tested", "voicemail" in the inbox, "E-sign + escrow … hand off to title", "Overnight comp run against the buy-box" | Removed or corrected. Quotes card 02 now states the registered buy-box claim (checked the moment a lead is stored) |
| 25 | Changelog "Native e-signing" | "…or paying a third-party signing vendor" | Removed; marked corrected |
| 26 | Tax checklist (T-5, T-6) | "every certificate becomes a trackable lead"; "certificate into Deals → redemption clock and foreclosure timeline follow" | A delinquent roll makes leads, one per row, skipping existing owners; certificates are tracked on the redemption clock, not in Deals |
| 26 | Wizard + served onboarding copy | "I service notes — Collect & service notes for others"; "set your fee & escrow handling" | Pulled. The role is not offered and its copy is not served. Existing "service" orgs keep their persona and read the invest copy (the `?? invest` fallback) |

Two existing tests had counts that pinned the pulled role. Both were updated to the new truth, not deleted:
- `customerPersonas` floor 8 → 7 parsed choice rows;
- `onboardingVerticals` count 36 → 34 texts.

`scripts/inline-provenance-census.json`: Agents.tsx no longer has a "confidence" line, so its mechanical-baseline entry (2) and its adjudicated exception for the deleted row are removed.

## Falsification

Each mutation reintroduces one overclaim on its surface, then the file is restored. Results were measured on this branch.

**Cure pins** (`npx vitest run tests/unit/founderRuledClaimCures.test.tsx`, 32 tests):

| Mutation | Result |
|---|---|
| M1 NM 33-county pre-load restored | red (2 failed) |
| M2 TX transfer-tax default restored | red (2) |
| M3 AR "live-verified statewide" restored | red (2) |
| M4 AZ "nightly-recomputed" LCS restored | red (2) |
| M5 CA "usury before a note can be created" restored | red (2) |
| M6 TX "creation is hard-blocked" (ATR) restored | red (2) |
| M7 changelog Radar "continuous scan" restored (served JSON) | red (2) |
| M8 changelog "free statewide cadastral" restored | red (1) |
| M9 changelog "quiet title on tax-delinquent deals" | red (1) |
| M10 changelog "criteria a deal was measured against" | red (1) |
| M11 changelog e-sign "third-party signing vendor" | red (1) |
| M12 correction mark dropped from the quiet-title entry | red (1) |
| M13 hero "— or run on ours" (served landing-copy.json) | red (1) |
| M14 checklist "Or keep running on ours" (served) | red (1) |
| M15 index.html meta "fix-and-flippers" | red (1) |
| M16 index.html JSON-LD "track rehabs" | red (1) |
| M17 landing.tsx meta "subdividers" | red (1) |
| M18 auth-page meta "rehabs" | red (1) |
| M19 Agents "Illustrative" label removed | red (1) |
| M20 Agents "Books calls" | red (1) |
| M21 Agents "Tone-matches each seller" | red (1) |
| M22 Agents "offer band with confidence" | red (1) |
| M23 Agents "10–20 comparables for any APN" | red (1) |
| M24 Agents Confidence sample row | red (1) |
| M25 Features "A/B tested" | red (1) |
| M26 Features voicemail inbox | red (1) |
| M27 Features "hand off to title" | red (1) |
| M28 Quotes "Overnight comp run" | red (1) |
| M29 tax "every certificate becomes a lead" (served) | red (1) |
| M30 tax "foreclosure timeline" (served) | red (1) |
| M31 servicing-for-others override served again | red (1) |
| M32 wizard "I service notes" choice restored | red (1) |
| M33 new unregistered /learn product claim ("Pax files every Florida recording") | red (1) |

**The gate itself** (`npm run truth-engine:audit-learn`). Each mutation changes the governed content or the proof, never the gate:

| Mutation | Result |
|---|---|
| G1 NM fabrication restored | exit 1: unregistered product claim |
| G2 new unsourced AcreOS sentence in a TX FAQ | exit 1 |
| G3 TX transfer-tax claim restored | exit 1 |
| G4 a Pax claim in an FL FAQ (not in valueProp) | exit 1 |
| G5 proof token that exists only in a code comment | exit 1: comments stripped |
| G6 proof file that does not exist | exit 1 |
| G7 a positive claim filed as a "disclaimer" | exit 1: no negation |
| G8 AR "live-verified, every county" restored | exit 1 |

All files restored. The restored tree is green: 32/32, and audit-learn exit 0.

## Found, not changed (outside the ruled list)

- `client/index.html` `og:description` / `twitter:description`: "One platform for every investor type … AI agents that act on your behalf". This is the same class as item 22, but the ruling did not name it.
- Landing `data.promise` says "Paid data … stays behind your own key", while the FAQ and the provider registry let paid lookups draw AcreOS credits. The two public statements should be reconciled.
- An existing note-servicer org re-running the wizard sees no selected note-role card, because its stored role is no longer offered. Its role is preserved: the prefill still validates "service".
