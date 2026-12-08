# Bar (g) claims pass — population read (shared by the five launch-vertical files)

**Method.** `docs/evidence/2026-12-08/claims-pass-walk.mjs` (run: `node docs/evidence/2026-12-08/claims-pass-walk.mjs . <outDir>`) walks
the population below. For `.ts/.tsx` it reads every string literal, template literal and JSX text node through the
TypeScript parser, so comments are never visited. For served `.json` it reads every string value line-accurately, and for
`.md/.html/.xml` it reads lines with HTML comments (multi-line included) and tags blanked by a character scan. Each string is then bucketed by per-vertical keyword patterns.
Every population member must match ≥1 file or the walk throws (vacuity floor). At main `f9c64d1` it read **140 files**:
it found 760 note strings, 151 tax, 146 wholesale, 159 buy-and-hold and 1,399 land. Most are vocabulary and labels, and
those were triaged by hand. The claims that assert what AcreOS *does* were verified against code. Three read-only
verification passes produced those verdicts, and this session spot-checked the ones acted on, plus every cure.

**Also read by hand, outside the walk:** `server/services/paxPersona.ts` (the live Pax vertical voice, `paxVerticalContext`).
It is vocabulary and domain framing only, and it makes no capability claim for any of the five. Also read by hand:
`scripts/audit-public-claims.ts` (CI claims register) and `scripts/audit-learn-pages.ts`.

**NOT read (stated, not assumed clean):**
- field notes: their bodies are DB rows served at `/field-notes/:slug`, not repo files;
- outbound lifecycle and drip email *templates stored in the DB*;
- `client/public/help-content.json` and `glossary.json`: walked, but only spot-triaged;
- in-app (post-signup) page copy other than onboarding, empty states and Pax starters;
- the server-rendered public land pages' HTML beyond `routes-seo-head.ts`;
- `server/ai/tools.ts` / `supportAgent.ts` tool descriptions: walked, but triaged only for the five verticals' starter questions;
- `content/business|strategy/*` (internal, not served).

**Served vs not served.** `content/learn/**` is served publicly (`/learn/<vertical>/<state>`, `vite.config.ts:367`).
`content/blog|emails|marketing|outreach|demo` and `docs/marketing/**` are not served by any code path. They were read, but
their publication state (e.g. Substack) cannot be determined from the repo, so their claims are not graded here.

## Claims registers this pass traces against (all in-repo)
- `shared/governance/evidenceLadder.ts` — one capability line per vertical. All five are `decided`, E1, with proof
  `tests/unit/verticalReadiness.test.ts` (verticalEntry ~line 87). Claim text: "The <name> vertical closes the canonical loop
  (scenario → decision snapshot)". Measured at main with `publicMaturityOf`: each of the five is registry `core` → public
  `core`, with no caveat.
- `shared/business-types/publicClaims.ts` — the tier projection (`publicMaturityOf`). `PUBLIC_CLAIM_DEMOTIONS = {}`.
- `tests/unit/verticalReadiness.test.ts:189` — `FD1_CORE_ON_SURFACED_EVIDENCE = {}`. **No launch vertical's public tier
  rests on `surfaced` evidence.**
- `scripts/audit-public-claims.ts` — about 20 landing claims plus 27 `/trust` sentences, sentence-level (CI `truth-engine:audit`).
- `scripts/audit-learn-pages.ts` — checks only § citations. Product claims without a § token pass unchecked.

The COO-side "claims register CR-0xx" is referenced in-repo (e.g. `docs/marketing/blog/the-note-that-stopped-paying.md:99`),
but it is not in `docs/`. This pass could not read it.

## Population (category · file · strings read)
```
landing	client/src/lib/landing-copy.ts	0
landing	client/src/pages/landing.tsx	6
landing	client/src/pages/landing/Agents.tsx	29
landing	client/src/pages/landing/DataProvenance.tsx	1
landing	client/src/pages/landing/DayInLife.tsx	26
landing	client/src/pages/landing/FAQ.tsx	16
landing	client/src/pages/landing/Features.tsx	19
landing	client/src/pages/landing/FinalCTA.tsx	8
landing	client/src/pages/landing/Footer.tsx	7
landing	client/src/pages/landing/Hero.tsx	27
landing	client/src/pages/landing/HowItWorks.tsx	0
landing	client/src/pages/landing/LandCreditScore.tsx	27
landing	client/src/pages/landing/LandingNav.tsx	3
landing	client/src/pages/landing/Positioning.tsx	10
landing	client/src/pages/landing/Pricing.tsx	7
landing	client/src/pages/landing/ProductShots.tsx	22
landing	client/src/pages/landing/Quotes.tsx	18
landing	client/src/pages/landing/copy.ts	73
public-pages	client/src/components/public-footer.tsx	18
public-pages	client/src/components/public-land/LandFactsSection.tsx	29
public-pages	client/src/pages/changelog.tsx	28
public-pages	client/src/pages/compare/ComparisonPage.tsx	33
public-pages	client/src/pages/compare/acreos-vs-dealmachine.tsx	10
public-pages	client/src/pages/compare/acreos-vs-propstream.tsx	9
public-pages	client/src/pages/field-note-detail.tsx	20
public-pages	client/src/pages/field-notes-archive.tsx	22
public-pages	client/src/pages/founding-member.tsx	26
public-pages	client/src/pages/glossary.tsx	28
public-pages	client/src/pages/learn/DataSnapshotBand.tsx	12
public-pages	client/src/pages/learn/county-registry.ts	1
public-pages	client/src/pages/learn/county.tsx	58
public-pages	client/src/pages/learn/index.tsx	36
public-pages	client/src/pages/learn/registry.ts	1
public-pages	client/src/pages/learn/state-vertical.tsx	82
public-pages	client/src/pages/learn/types.ts	0
public-pages	client/src/pages/pricing.tsx	72
public-pages	client/src/pages/privacy.tsx	23
public-pages	client/src/pages/public-county-guide.tsx	60
public-pages	client/src/pages/public-parcel-report.tsx	122
public-pages	client/src/pages/security.tsx	66
public-pages	client/src/pages/status.tsx	28
public-pages	client/src/pages/sub-processors.tsx	32
public-pages	client/src/pages/terms-history.tsx	16
public-pages	client/src/pages/terms.tsx	17
public-pages	client/src/pages/tools/calculator-embed.tsx	3
public-pages	client/src/pages/tools/calculator.tsx	21
public-pages	client/src/pages/tools/landlocked.tsx	44
public-pages	client/src/pages/tools/parcel-check.tsx	95
public-pages	client/src/pages/transparency.tsx	87
public-pages	client/src/pages/trust.tsx	19
public-pages	client/src/pages/why.tsx	20
signup-onboarding	client/src/lib/personaFit.ts	1
signup-onboarding	client/src/lib/personaVocabulary.ts	148
signup-onboarding	client/src/pages/auth-page.tsx	64
signup-onboarding	client/src/pages/onboarding-v2.tsx	102
signup-onboarding	shared/models/persona-mapping.ts	0
signup-onboarding	shared/onboarding/sampleSetCounts.ts	0
served-data	client/index.html	22
served-data	client/public/a2p-10dlc.json	41
served-data	client/public/customer-changelog.json	55
served-data	client/public/deposit-return-rules.json	21
served-data	client/public/glossary.json	37
served-data	client/public/help-content.json	57
served-data	client/public/landing-copy.json	73
served-data	client/public/legal-readiness.json	93
served-data	client/public/manifest.json	6
served-data	client/public/note-tape-fields.json	115
served-data	client/public/onboarding-checklist.json	98
served-data	client/public/onboarding-verticals.json	68
served-data	client/public/outreach-templates.json	65
served-data	client/public/palette-verbs.json	19
served-data	client/public/sitemap.xml	0
served-data	client/public/sub-processors.json	62
served-data	client/public/trust-content.json	39
served-data	client/src/data/cmdk-verbs-data.ts	13
served-data	client/src/data/customer-changelog.ts	55
served-data	client/src/data/help-content-data.ts	57
served-data	client/src/data/legal-readiness-data.ts	93
served-data	client/src/data/onboarding-checklist-data.ts	83
served-data	client/src/data/onboarding-verticals-data.ts	68
served-data	client/src/data/sub-processors.ts	66
served-data	client/src/data/trust-content-data.ts	39
registry	shared/business-types.ts	9
registry	shared/business-types/publicClaims.ts	7
registry	shared/business-types/readiness.ts	0
registry	shared/governance/evidenceLadder.ts	46
pax	server/ai/buyHoldTools.ts	60
pax	server/ai/landTools.ts	47
pax	server/ai/notesTools.ts	46
pax	server/ai/paxExecutivePrompt.ts	2
pax	server/ai/supportAgent.ts	1073
pax	server/ai/taxCertificateTools.ts	31
pax	server/ai/tools.ts	779
pax	server/ai/wholesaleTools.ts	78
pax	server/services/pax/personaContext.ts	1
email-seo	server/routes-seo-head.ts	8
email-seo	server/services/lifecycleProgram.ts	9
email-seo	server/services/onboarding.ts	145
email-seo	server/services/onboardingEnhancements.ts	27
content	content/blog/automate-pipeline.md	52
content	content/blog/free-data-sources.md	79
content	content/blog/seller-finance-guide.md	71
content	content/demo/demo-script.md	34
content	content/emails/onboarding-sequence.md	79
content	content/learn/county/arizona/cochise.json	28
content	content/learn/county/arizona/navajo.json	28
content	content/learn/county/texas/brewster.json	28
content	content/learn/land-flipping/arizona.json	61
content	content/learn/land-flipping/arkansas.json	63
content	content/learn/land-flipping/florida.json	67
content	content/learn/land-flipping/new-mexico.json	64
content	content/learn/land-flipping/texas.json	64
content	content/learn/note-investing/california.json	50
content	content/learn/note-investing/florida.json	48
content	content/learn/note-investing/georgia.json	46
content	content/learn/note-investing/ohio.json	59
content	content/learn/note-investing/texas.json	47
content	content/marketing/pricing-faq.md	40
content	content/marketing/referral-copy.md	35
content	content/outreach/beta-recruitment-messages.md	11
marketing-docs	docs/marketing/blog/direct-mail-without-spray.md	82
marketing-docs	docs/marketing/blog/the-buy-box-defined-six-filters.md	74
marketing-docs	docs/marketing/blog/the-note-that-stopped-paying.md	74
marketing-docs	docs/marketing/blog/what-an-ai-assistant-should-do-for-a-land-investor.md	71
marketing-docs	docs/marketing/linkedin-org-page-setup.md	112
marketing-docs	docs/marketing/outreach/day-1-buy-box-overnight.md	75
marketing-docs	docs/marketing/outreach/day-13-trial-ending-tomorrow.md	87
marketing-docs	docs/marketing/outreach/day-30-trial-ended-no-conversion.md	107
marketing-docs	docs/marketing/outreach/day-5-parcel-viewed-no-mail.md	89
marketing-docs	docs/marketing/phase-zero-two-content-runway.md	65
marketing-docs	docs/marketing/publish-substack-post-1-instructions.md	61
marketing-docs	docs/marketing/x-threads/01-six-tabs-one-thread.md	29
marketing-docs	docs/marketing/x-threads/02-pax-runs-overnight.md	33
marketing-docs	docs/marketing/x-threads/03-beta-is-on-the-page.md	27
marketing-docs	docs/marketing/x-threads/04-note-stopped-paying.md	34
marketing-docs	docs/marketing/x-threads/05-two-hundred-not-fifty-thousand.md	41
public-docs	README.md	64
public-docs	docs/legal/data-processing-agreement.md	101
public-docs	docs/legal/privacy-policy.md	138
public-docs	docs/legal/terms-of-service.md	121
```
