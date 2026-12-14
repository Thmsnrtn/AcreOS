/**
 * CJ2 personalization matcher — the fact model behind the CJ2 contract in
 * pax-personalization.spec.ts. Pure module (no imports) so the unit suite
 * (tests/unit/paxPersonalizationMatch.test.ts) exercises the EXACT logic
 * the Playwright spec asserts with — no parallel reimplementation to drift.
 *
 * ── Why facts, not tokens (CJ2-ND4, 2026-12-10) ─────────────────────────
 * The pre-ND4 assertion required the response to recite one of the
 * onboarding-captured context tokens (land / Texas / intermediate /
 * Hill Country / invest*). That premise died with P-13: the onboarding
 * capture step (PaxContextStep) was deleted 2026-06-20, capture moved to
 * Settings, and per server/services/pax/userContext.ts the stored
 * vertical has NO prompt effect by design — the appendix calibrates tone,
 * nothing compels recital. Sampled live responses (staging ai_messages
 * 526–534 for this suite's fixture org) hit a token in only 1 of 5 cases,
 * and that one by accident (a campaign name). The assertion was
 * unmeetable-by-design, not a product failure.
 *
 * What Pax DOES do by design — and what every sampled response shows — is
 * personalize from PORTFOLIO STATE: the org's actual leads / properties /
 * deals / notes / campaigns, with their real counts and figures. That is
 * the behaviour this matcher asserts.
 *
 * ── The contract ────────────────────────────────────────────────────────
 * A response is "personalized" iff BOTH hold:
 *   1. it references at least TWO DISTINCT seeded facts (fact groups
 *      below) — one stray number is not personalization; and
 *   2. it is not a generic no-data answer (GENERIC_NO_DATA_PATTERNS).
 * That is strictly stronger than the old bar (ANY single lexical token,
 * including the bare word "land", passed). A generic answer — capability
 * intro, or an honest empty-portfolio answer for an org with no data —
 * contains zero seeded facts and fails leg 1 by construction.
 *
 * ── CJ2-ND5 (2026-12-11): the generic veto is evidence-bounded ─────────
 * During the ND4 cure proof runs, ONE CJ2 attempt scored genericNoData:
 * true despite hitting five fact groups, then passed identically on
 * retry. Reconstruction (unit-proven below): the two legs were composed
 * as if mutually exclusive — ANY generic-shaped phrase anywhere in the
 * text vetoed ANY amount of fact evidence. Real personalized phrasing
 * violates that exclusivity routinely: "your portfolio is far from
 * empty: 7 leads, 8 properties…", "zero deals closed this month, but
 * your note pays $419.52/mo", "you haven't added any new leads this
 * week" — each is a fully personalized answer the old composition
 * scored generic. The veto's premise is that the response reports
 * having NO data; a response reciting a majority of the org's seeded
 * facts demonstrably HAS the data, so the shape match is necessarily
 * incidental (negated or sub-scoped) and cannot veto. The veto
 * therefore applies only below FACT_EVIDENCE_OVERRIDE fact groups —
 * it keeps its teeth exactly where it matters (a thin or zero-fact
 * answer with a generic shape still fails), and a zero-fact generic
 * answer still scores genericNoData: true and personalized: false.
 * genericNoData stays the raw shape match (the diagnostic the spec
 * records); genericVetoApplied records whether it decided the verdict.
 *
 * ── Fixture basis (the seeded facts) ────────────────────────────────────
 * The CJ2 identity resolves to a fixture org whose portfolio is SEEDED,
 * so its facts are known constants, defined by the seeders — not strings
 * copied out of one lucky response:
 *   · server/services/onboarding/sampleSeeder.ts,
 *     buildLandFlipperFixtures: 5 leads; 3 properties (5.25 + 2.5 + 10.0
 *     acres); 2 deals (1 closed acquisition, 1 disposition in escrow);
 *     1 seller-financed note — $419.52/mo payment, $18,500 balance.
 *   · the SDWALK walk seeds on the same org: +2 leads, +5 properties
 *     (38 acres), giving the totals Pax reports: 7 leads, 8 properties,
 *     55.75 acres, plus 4 draft campaigns (Acquisition Mailer, Follow-Up
 *     Sequence, Land Acquisition, Lot Buyer Outreach).
 * Counts are matched as ONE group each among seven: if a future walk seed
 * adds rows to the fixture org, that group simply stops hitting and the
 * remaining groups still carry the ≥2 bar — the contract degrades
 * gracefully instead of flaking on an exact total.
 *
 * Number formatting varies across real responses ($419.52/mo, $420/mo and
 * $419/mo were all observed for the same note; 55.75 acres and ~56 acres
 * for the same total), so every group carries the observed renderings of
 * its fact, matched flexibly — never a single literal string.
 */

export interface PortfolioFactGroup {
  /** Stable id, recorded in the spec's attachment for diagnosis. */
  id: string;
  /** Human label for failure messages. */
  label: string;
  /** Any one pattern hitting counts the group as referenced. */
  patterns: RegExp[];
}

export const PORTFOLIO_FACT_GROUPS: PortfolioFactGroup[] = [
  {
    id: "note-payment",
    label: "seeded note payment ($419.52/mo)",
    patterns: [/\b419\.52\b/, /\$\s?419\b/, /\$\s?420\s*\/?\s*mo/i],
  },
  {
    id: "note-balance",
    label: "seeded note balance ($18,500)",
    patterns: [/\b18,?500\b/, /\$\s?18\.5\s?k\b/i],
  },
  {
    id: "total-acreage",
    label: "seeded total acreage (55.75 acres)",
    patterns: [/\b55\.75\b/, /~\s?56\s+acres/i, /\b56\s+acres/i],
  },
  {
    id: "lead-count",
    label: "seeded lead count (7 leads)",
    patterns: [/\b7\s+(?:total\s+)?leads?\b/i],
  },
  {
    id: "property-count",
    label: "seeded property count (8 properties)",
    patterns: [/\b8\s+properties\b/i],
  },
  {
    id: "deal-pipeline",
    label: "seeded deal state (1 closed, 1 in escrow, $55k pipeline)",
    patterns: [/\bin escrow\b/i, /\$\s?55\s?k\b/i],
  },
  {
    id: "campaign-count",
    label: "seeded draft campaigns (4)",
    patterns: [
      /\b4\s+(?:draft\s+|marketing\s+|email\/mail\s+)?campaigns?\b/i,
      /\bLand Acquisition\b/,
      /\bLot Buyer Outreach\b/,
    ],
  },
];

/**
 * Shapes of a generic no-data answer: an empty-portfolio report or a
 * no-context deflection. A genuinely personalized response to THIS
 * fixture org (which has data) never takes these shapes; the patterns
 * are deliberately narrow so portfolio talk ("zero mailers sent", "no
 * outreach yet") does not trip them.
 */
export const GENERIC_NO_DATA_PATTERNS: RegExp[] = [
  /\bzero (leads|properties|deals|notes)\b/i,
  /don'?t have (any )?(information|data|details) about (you|your)/i,
  /\bno (information|data) (about|on) (you|your)\b/i,
  // "… is … empty" — the gap between "is" and "empty" is tempered
  // against negation (CJ2-ND5): "your portfolio is not empty" and
  // "is far from empty" assert the OPPOSITE of the no-data shape and
  // must never match it. "Your system is clean but empty" (the
  // captured empty-portfolio control) still matches.
  /(system|portfolio|account|pipeline) is (?:(?!\b(?:not|never|far|anything)\b)[^.]){0,24}\bempty\b/i,
  /haven'?t (yet )?(added|imported|created) any/i,
  /get started by (adding|importing) your first/i,
];

export interface PaxPersonalizationEvaluation {
  /** Ids of the distinct seeded-fact groups the response references. */
  factGroupsHit: string[];
  /** True when the response matches a generic no-data shape (raw). */
  genericNoData: boolean;
  /**
   * True when the generic shape actually decided the verdict — i.e.
   * it matched AND the fact evidence was too thin to override it
   * (CJ2-ND5). False whenever the response carries
   * FACT_EVIDENCE_OVERRIDE or more fact groups, however it is phrased.
   */
  genericVetoApplied: boolean;
  /** The contract verdict: ≥2 distinct fact groups AND no applied veto. */
  personalized: boolean;
}

export const MIN_FACT_GROUPS = 2;

/**
 * Fact-evidence override (CJ2-ND5): at this many distinct seeded fact
 * groups — a majority of the seven — the response demonstrably carries
 * the org's data, so a generic-shaped phrase in it is incidental
 * (negated or sub-scoped) and the generic veto cannot apply. Below it,
 * the veto applies in full.
 */
export const FACT_EVIDENCE_OVERRIDE = 4;

export function evaluatePaxPersonalization(
  responseText: string,
): PaxPersonalizationEvaluation {
  const factGroupsHit = PORTFOLIO_FACT_GROUPS.filter((group) =>
    group.patterns.some((re) => re.test(responseText)),
  ).map((group) => group.id);
  const genericNoData = GENERIC_NO_DATA_PATTERNS.some((re) =>
    re.test(responseText),
  );
  const genericVetoApplied =
    genericNoData && factGroupsHit.length < FACT_EVIDENCE_OVERRIDE;
  return {
    factGroupsHit,
    genericNoData,
    genericVetoApplied,
    personalized:
      factGroupsHit.length >= MIN_FACT_GROUPS && !genericVetoApplied,
  };
}
