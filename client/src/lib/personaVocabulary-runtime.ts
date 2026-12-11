/**
 * Client runtime form of the persona vocabulary registry.
 *
 * The vocabulary TABLE is served data, not bundle JS (BD-6 / #524 pattern,
 * founder-bundle diet 2026-12-10): the Vite plugin in vite.config.ts
 * ("acreos-persona-vocabulary") inlines
 * client/src/lib/persona-vocabulary-data.json verbatim into both SPA
 * shells as `window.__PERSONA_VOCABULARY__` in a classic script that runs
 * before the deferred module bundle, so every consumer below reads the
 * table SYNCHRONOUSLY at first render — the same terms, in the same
 * order, with the same timing as when the table lived in this bundle.
 * (A fetched copy would leave a window where persona-gated labels render
 * with no vocabulary and then repaint; the shell applies terms in EVERY
 * render, first paint included.)
 *
 * The source of truth stays client/src/lib/personaVocabulary.ts: the
 * tests and the asset generator (scripts/persona-vocabulary-asset.mts)
 * import it directly, and
 * tests/unit/personaVocabularyServedAsData.test.ts pins this module's
 * behaviour to that module's over every key × persona × business-type
 * combination, and the served asset deep-equal to the module's data.
 * Edit the vocabulary THERE and regenerate the asset.
 */
import type { Persona } from "@shared/models/auth";
import type { VocabularyKey } from "./personaVocabulary";

export type { VocabularyKey };

type VocabularyMap = Partial<Record<Persona, string>>;

/** The served-data shape of client/src/lib/persona-vocabulary-data.json. */
export interface PersonaVocabularyData {
  vocabulary: Record<string, VocabularyMap>;
  businessTypeOverrides: Partial<Record<string, Partial<Record<VocabularyKey, string>>>>;
  dealStageBaseLabel: Record<string, string>;
}

declare global {
  interface Window {
    __PERSONA_VOCABULARY__?: PersonaVocabularyData;
  }
}

// Read off globalThis (in the browser the inline script's
// `window.__PERSONA_VOCABULARY__ = …` IS the global binding) so the
// pin suite can install the same global under the node test env.
const INJECTED: PersonaVocabularyData | undefined = (
  globalThis as { __PERSONA_VOCABULARY__?: PersonaVocabularyData }
).__PERSONA_VOCABULARY__;

if (!INJECTED) {
  // Unreachable while the wiring pins hold (the plugin serves both
  // shells; CI fails if the asset or the injection drifts). If it ever
  // did happen at runtime, the empty table degrades every term to the
  // source module's own missing-key behaviour (the key string itself —
  // visible in dev, never silently wrong) while this error keeps the
  // break loud instead of silent.
  console.error(
    "[personaVocabulary] window.__PERSONA_VOCABULARY__ is missing — " +
      "the shell was served without the vocabulary data; persona terms fall back to their keys for this load.",
  );
}

const DATA: PersonaVocabularyData = INJECTED ?? {
  vocabulary: {},
  businessTypeOverrides: {},
  dealStageBaseLabel: {},
};

const VOCABULARY: Partial<Record<VocabularyKey, VocabularyMap>> = DATA.vocabulary;

/** Every registry key — read by the vocabulary-adoption gate (tests). */
export const VOCABULARY_KEYS = Object.keys(VOCABULARY) as VocabularyKey[];

const DEFAULT_PERSONA: Persona = "land_investor";

const BUSINESS_TYPE_OVERRIDES = DATA.businessTypeOverrides;

/** `getTerm`, with the org's businessType override layered over the persona's term. */
export function getTermForBusinessType(
  key: VocabularyKey,
  persona: Persona | null | undefined,
  businessType: string | null | undefined,
): string {
  const override = businessType ? BUSINESS_TYPE_OVERRIDES[businessType]?.[key] : undefined;
  return override ?? getTerm(key, persona);
}

export function getTerm(key: VocabularyKey, persona: Persona | null | undefined): string {
  const entry = VOCABULARY[key];
  const resolved = persona ?? DEFAULT_PERSONA;
  return entry?.[resolved] ?? entry?.[DEFAULT_PERSONA] ?? key;
}

/**
 * The deal pipeline's stages, in the order a deal moves. The two
 * persona-carrying stage labels resolve through the served table in
 * dealStageLabel below — identical semantics to the source module; see
 * its documentation for why every stage-naming surface reads it there.
 * This literal is code, not table data (a six-stage tuple whose literal
 * type call sites rely on); the pin suite holds it equal to the source
 * module's.
 */
export const DEAL_STAGE_ORDER = [
  "negotiating",
  "offer_sent",
  "countered",
  "accepted",
  "in_escrow",
  "closed",
] as const;

const DEAL_STAGE_BASE_LABEL: Record<string, string> = DATA.dealStageBaseLabel;

export function dealStageLabel(stage: string, persona: Persona | null | undefined): string {
  if (stage === "offer_sent") return `${getTerm("entity.offer", persona)} sent`;
  if (stage === "closed") return getTerm("pipeline.stage.closed", persona);
  const base = DEAL_STAGE_BASE_LABEL[stage];
  if (base) return base;
  // An unknown stored value is humanised, never printed raw.
  const spaced = stage.replace(/_/g, " ");
  return spaced.charAt(0).toUpperCase() + spaced.slice(1);
}

export const PERSONAS: readonly Persona[] = [
  "land_investor",
  "note_investor",
  "note_originator",
  "note_servicer",
  "tax_delinquent",
  "wholesaler",
  "subdivider",
  "fix_flipper",
  "landlord",
];

/**
 * Map the org-level `investorType` column ('land' | 'notes' | 'both') to
 * the persona key the vocabulary registry expects. Identical semantics
 * to the source module — see its documentation for the mixed-surface
 * rule.
 */
export function personaForInvestorType(
  investorType: string | null | undefined,
): Persona {
  if (investorType === "notes" || investorType === "both") return "note_investor";
  return "land_investor";
}
