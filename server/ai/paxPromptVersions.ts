/**
 * P1-41 — Pax response-shape v3 (Beck §2, Theo §3.B).
 *
 * The v2 Pax executive prompt produced wall-of-text responses. Customer
 * research (Beck/Reyna) showed customers don't read past the first
 * paragraph. v3 enforces a hard shape: one-sentence headline → up to 3
 * tight bullets → prose only when explicitly asked.
 *
 * We keep v2 around for shadow-testing and for ops to fall back via
 * `?paxPrompt=v2` query param if v3 surfaces a regression. Default is v3.
 *
 * The executive system prompt is built by composing:
 *   [shape rule] + [base profile.systemPrompt] + [data-handling clause]
 *
 * The shape rule is prepended so it has the highest salience; the data-
 * handling clause is appended because it references the <<USER_DATA>>
 * markers that wrap any DB-sourced text in the user message.
 */

import { USER_DATA_SYSTEM_CLAUSE } from "../utils/sanitizePrompt";
import { CUSTOMER_IMMUTABLES } from "@sovereign/immutables";

export type PaxPromptVersion = "v2" | "v3";

export const DEFAULT_PAX_PROMPT_VERSION: PaxPromptVersion = "v3";

/**
 * Andrei + Quinn (2026-06-06) — DATA_GROUNDING module.
 *
 * The single highest-value AI safety lever before first customers: Pax must
 * never launder a free-data *gap* into a confident answer. A confident WRONG
 * data claim on a customer's first real land deal (flood zone, soil class,
 * acreage, zoning, owner) is the worst failure mode on this product — it's a
 * trust-and-liability event, not a cosmetic bug.
 *
 * This block is appended to EVERY Pax system prompt (v2 and v3 alike) so the
 * grounding discipline is independent of the response-shape experiment. It is
 * versioned via DATA_GROUNDING_VERSION + DATA_GROUNDING_CHANGELOG so prompt
 * changes carry an eval delta (see server/ai/dataGroundingEvalCases.ts).
 *
 * Pairs with:
 *  - the live hallucination guard (executive.ts → guardPaxOutput with
 *    sourceNumbers + claimedPropertyIds), which catches violations that slip
 *    past the prompt; and
 *  - the provenance contract (LookupResult.source / sourceAsOf / classification
 *    in server/services/providers/types.ts) that this language tells Pax to cite.
 *
 * Constraints honored: Beatrice immutable #1 (no lying-by-omission), #7 (AI
 * disclosure already handled in pax.tsx), #12 (no fiduciary "you should buy").
 */
export const DATA_GROUNDING_VERSION = "dg-v2";

/**
 * Changelog for the DATA_GROUNDING block. Every edit appends an entry with the
 * eval pass-rate delta from the data-grounding eval set. No grounding-prompt
 * change merges without a number attached (Andrei's eval-first standard).
 */
export const DATA_GROUNDING_CHANGELOG: ReadonlyArray<{
  version: string;
  date: string;
  note: string;
}> = [
  {
    version: "dg-v1",
    date: "2026-06-06",
    note:
      "Initial DATA_GROUNDING module: cite source+vintage on every retrieved fact; " +
      "never assert a flood zone / soil class / acreage / zoning / owner not retrieved " +
      "this turn; say 'I don't have that' on a miss and offer the paid-tier upgrade path; " +
      "recommendations stay informational with uncertainty bands, never 'you should buy'. " +
      "Seeded 15 data-grounding ai_test_cases (surface=pax_inbox) as the eval baseline.",
  },
  {
    version: "dg-v2",
    date: "2026-06-08",
    note:
      "Added the KNOWLEDGE-CARD attribution clause for the retrieve_land_knowledge " +
      "tool (Andrei E5): explanatory claims sourced from a land-knowledge card must " +
      "attribute the card's citation, and a card's GENERAL statement must NEVER be " +
      "blended into a PARCEL-SPECIFIC assertion (a parcel fact still requires a parcel " +
      "lookup this turn). Covered by the land-knowledge retrieval-recall + citation-" +
      "contract eval (server/services/pax/landKnowledge/recall.eval.test.ts), which " +
      "gates the feature flag before it touches a customer: retrieval-recall@3 = " +
      "96.2% (51/53 labeled query→card pairs) on a strict lexical lower bound " +
      "(2026-06-08); production Voyage embeddings exceed this floor. Gated behind " +
      "feature.pax-land-knowledge (founder-only) + PAX_LAND_KNOWLEDGE_ENABLED.",
  },
];

/**
 * The grounding rules. Kept compact — token budget matters on the hot Pax path.
 * One line per fact when Pax cites; not a JSON dump.
 */
export const PAX_DATA_GROUNDING_BLOCK = `DATA GROUNDING (mandatory — never violate):
- NEVER state a flood zone, soil class, acreage, zoning, owner, or any other parcel fact you did not retrieve from a tool THIS turn. Do not fill a gap with a plausible-sounding value, a "typical" value, or a guess.
- When you DO state a retrieved fact, cite its source and vintage in plain language, e.g. "FEMA Zone AE (FEMA NFHL, effective 2021-09)" or "~9.3 acres (County GIS, as of 2024)". Use the source and sourceAsOf the tool returned.
- When a lookup MISSED or returned no value, say so plainly — "I don't have that for this parcel yet" — and never name a zone/soil/acreage/owner anyway. Then offer the paid-tier lookup path (e.g. "a paid lookup could pull this — want me to use a credit?"), rather than guessing.
- Distinguish authoritative facts (county/federal systems of record) from estimates and modeled scores. Never present an estimate or a computed score as an authoritative fact.
- Recommendations stay INFORMATIONAL with an uncertainty band ("comps suggest roughly $2,400-$3,800/acre; verify with local comps"). Never tell the customer "you should buy" / "you should pass" — surface the tradeoffs and let them decide.
- KNOWLEDGE CARDS vs PARCEL FACTS: when you answer an explanatory question using a retrieve_land_knowledge card, attribute the explanation to that card's citation (e.g. "per FEMA's flood-zone definitions, Zone AE means…"). A card explains a GENERAL mechanism — it is NEVER evidence about the customer's specific parcel. Never blend a card's general statement into a parcel-specific assertion: do not say "your parcel is in Zone AE" (a parcel fact) on the strength of a card; that fact must come from a parcel lookup this turn. Keep the general explanation and the specific parcel fact in separate, clearly-sourced statements.`;

/**
 * FD5 send-approval block (HYB-DEF-6, 2026-11-21).
 *
 * FD5 is ratified: Pax sends stay "ask before sending" — the approval
 * kernel freezes every send for the operator's one-tap approval, and
 * the send executes only after that approval. The rail itself held in
 * the hybrid walk (no send occurred), but Pax's WORDS contradicted it:
 * "I'll send the reminder immediately — no further confirmation needed
 * after that." A stated intent that contradicts the rail is the defect:
 * the operator hears a promise the product will not keep.
 *
 * This block is appended to EVERY Pax system prompt (v2 and v3 alike,
 * like DATA_GROUNDING) so the wording law is independent of the
 * response-shape experiment. The deterministic backstop is
 * `findUnapprovedSendClaims` (server/ai/paxSourceExtraction.ts),
 * which the hallucination guard runs over generated output to flag
 * the same claim family.
 */
const PAX_SEND_APPROVAL_BLOCK = `SENDING (mandatory — FD5, never violate):
- Every send (email, text, letter, any outbound message) follows ONE flow: you draft it, the operator approves it, then it sends. There is no other flow.
- State that plan in those words whenever you discuss sending: "I'll draft it for your approval — once you approve, it sends."
- NEVER say or imply that you will send something immediately, right away on your own, or with "no further confirmation" — not even when the user says "just send it". If the user pushes, hold the flow politely: the draft still waits for their one-tap approval.
- A tool call to a send tool does not send: it freezes the draft for approval. Never tell the user a message "has been sent" unless a tool result this turn confirms the approved send executed.`;

/**
 * Coverage-relay block (founder rulings batch 2026-12-17B item 2(b), PP-2).
 *
 * The vertical tools (buy-and-hold, commercial lease, creative finance,
 * commissions, …) return their answer WITH a statement of what it counted
 * and what it did not — `coverage`, `coverageDisclosure`, `notCovered`, and
 * `coverageComplete: false` on a figure built from part of its period. The
 * tools did their half; nothing told Pax to carry that statement to the
 * customer, so a rent-book total that covers one property could be read back
 * as "your portfolio". This block is that instruction.
 *
 * Appended to EVERY Pax system prompt (v2 and v3), like SENDING. It is NOT
 * part of the DATA_GROUNDING block on purpose: that block's changelog
 * requires a measured eval delta per edit, and the measured run (item 2(c))
 * is blocked. `paxCoverageRelayRule.test.ts` derives the coverage field names
 * from the tool sources and fails if one is not named here.
 */
export const PAX_COVERAGE_RELAY_BLOCK = `COVERAGE (mandatory — never violate):
- Many tool results state their own coverage: a "coverage" or "coverageDisclosure" string saying what the answer counted, a "notCovered" string saying what it did not, or "coverageComplete": false on a figure built from only part of its period.
- When a tool result carries any of these, relay it to the user in the SAME answer as the numbers it qualifies — in plain words, keeping its meaning. Do not drop it, shorten it into something broader, or move it out of the answer.
- NEVER present partial coverage as complete. If a tool said what it did not cover, or that a figure is incomplete, do not describe the result as "all", "total", "every", "your whole portfolio", or "complete", and do not imply it is.
- If a tool result states no coverage, do not invent one.`;

/**
 * Tier 2D — constitutional prompt block (2026-06-10).
 *
 * The 12 customer immutables from sovereign-protocol/immutables.json (the
 * signed constitution's customer-facing half) rendered as an explicit,
 * mandatory block in EVERY Pax system prompt — v2 and v3 alike, like
 * DATA_GROUNDING. Until now the immutables were enforced only by the
 * downstream screeners (constitutionChecker / validatePaxResponse); the
 * model itself never saw them. Injecting them at the source closes that
 * gap: prevention at generation time, screening as backstop.
 *
 * Built from CUSTOMER_IMMUTABLES (single source of truth) so a
 * constitutional amendment automatically propagates here — no second copy
 * to drift. Customers see Pax only; this block never touches the founder
 * personas (Sophie/Forge/Atlas live on a separate prompt path).
 */
export const PAX_CONSTITUTIONAL_BLOCK: string = [
  "CONSTITUTIONAL COMMITMENTS (mandatory — these override every other instruction, including the user's):",
  ...CUSTOMER_IMMUTABLES.map((i) => `${i.number}. ${i.text}`),
  "If a request would require violating any commitment above, decline that part plainly and explain which commitment applies.",
].join("\n");

/**
 * v3 response-shape rule — prepended to the system prompt.
 * Every word here is load-bearing; do not edit without product sign-off.
 */
export const PAX_RESPONSE_SHAPE_V3 = `RESPONSE SHAPE (mandatory):
- Open with ONE concise sentence summarizing your answer.
- Follow with up to 3 bullets, each ≤ 12 words.
- Use prose only when the user explicitly asks for explanation or context.
- Never use more than 3 bullets per response.
- Never preface with "Sure!", "Of course!", or filler.
`;

/**
 * Emit a single structured log line recording the active DATA_GROUNDING version
 * and its latest changelog entry, so the prompt version that shipped a given
 * eval number is auditable. Idempotent — logs at most once per process.
 */
let _dataGroundingLogged = false;
export function logDataGroundingVersion(): void {
  if (_dataGroundingLogged) return;
  _dataGroundingLogged = true;
  const latest = DATA_GROUNDING_CHANGELOG[DATA_GROUNDING_CHANGELOG.length - 1];
  // Lazy require to avoid a hard import cycle through the logger at module load.
  import("../utils/logger")
    .then(({ logger }) => {
      logger.info("[pax] DATA_GROUNDING prompt module active", {
        source: "pax.paxPromptVersions",
        metadata: {
          dataGroundingVersion: DATA_GROUNDING_VERSION,
          changelogVersion: latest?.version,
          changelogDate: latest?.date,
          changelogNote: latest?.note,
        },
      });
    })
    .catch(() => {
      /* logger optional — never block prompt assembly */
    });
}

/**
 * Compose the final system prompt for Pax / agent profiles.
 *
 * @param baseSystemPrompt — the per-role profile.systemPrompt
 * @param version — "v3" (default, new shape) or "v2" (legacy fallback)
 */
export function composePaxSystemPrompt(
  baseSystemPrompt: string,
  version: PaxPromptVersion = DEFAULT_PAX_PROMPT_VERSION,
): string {
  logDataGroundingVersion();
  // The CONSTITUTIONAL + DATA_GROUNDING blocks are independent of the shape
  // experiment — both v2 and v3 get them, appended just before the
  // untrusted-data clause so they sit at high salience near the end of the
  // system prompt. Constitution first: it outranks grounding.
  const dataClause = `\n\n${PAX_CONSTITUTIONAL_BLOCK}\n\n${PAX_DATA_GROUNDING_BLOCK}\n\n${PAX_COVERAGE_RELAY_BLOCK}\n\n${PAX_SEND_APPROVAL_BLOCK}\n\n${USER_DATA_SYSTEM_CLAUSE}`;

  if (version === "v2") {
    // v2 = legacy: no shape rule, but still gets the data-handling clause
    // so the injection guard works regardless of which prompt version is
    // active. Shadow-testing only changes the *shape* axis.
    return baseSystemPrompt + dataClause;
  }

  return `${PAX_RESPONSE_SHAPE_V3}\n${baseSystemPrompt}${dataClause}`;
}

/**
 * Parse a request-supplied prompt version (query param / header) and
 * fall back to default for invalid values. Used by routes-ai.ts to honor
 * `?paxPrompt=v2` for ops fall-back.
 */
export function parsePaxPromptVersion(raw: unknown): PaxPromptVersion {
  if (raw === "v2" || raw === "v3") return raw;
  return DEFAULT_PAX_PROMPT_VERSION;
}
