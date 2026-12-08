// ============================================================================
// SERVER/SERVICES/PAX/VERTICALSYSTEMPROMPT.TS
// ----------------------------------------------------------------------------
// Pure prompt fragments for Pax's per-user personalization.
//
// ONE PERSONA SOURCE (P-13 slice 1, desk spec `p13-slice1-spec-2026-12.md`
// §3). Vertical VOICE in every Pax prompt comes from
// `server/services/paxPersona.ts` (system A), keyed by the org. This module
// contributes PERSONALIZATION only, through three voice-free helpers:
//   - buildExperienceLevelTone   (beginner / intermediate / expert)
//   - buildGoalsFraming          (investment goals)
//   - buildPersonalizationSection (address-as name, geographic focus)
// `server/services/pax/userContext.ts → buildUserScopedPromptAppendix`
// composes those, and nothing else, into the per-user appendix.
//
// `buildVerticalPromptAppendix` below is the OLD full-voice builder (a second
// vertical voice from `personas.ts`, falling open to land_investing). It is
// RETAINED TEST-ONLY: it must have no production caller, because a second
// callable voice builder is exactly how a tax org's prompt came to carry land
// voice. `tests/unit/paxOnePersonaSource.test.ts` fails if any production file
// calls it. Migrating `personas.ts`'s richer paragraphs INTO system A is a
// separate slice, never a wire-in of this function.
// ============================================================================

import type {
  PaxExperienceLevel,
  PaxInvestmentGoal,
  PaxVertical,
} from "@shared/schema/pax-verticals";
import { getPersonaOrDefault } from "./personas";

export interface VerticalPromptInput {
  vertical: PaxVertical | null;
  experienceLevel: PaxExperienceLevel | null;
  investmentGoals: PaxInvestmentGoal[];
  userDisplayName?: string;
  geographicFocus?: string;
}

// ----------------------------------------------------------------------------
// EXPERIENCE-LEVEL TONE
// ----------------------------------------------------------------------------

const EXPERIENCE_LEVEL_TONE: Record<PaxExperienceLevel, string> = {
  beginner:
    "Tone: explain context before terms; surface common pitfalls before they happen; use plain language without over-simplifying the math.",
  intermediate:
    "Tone: assume working vocabulary; surface non-obvious angles; offer the second-look on assumptions without belaboring fundamentals.",
  expert:
    "Tone: match their precision; be the second opinion, not the teacher; if you push back, push back on the specific number or assumption, not the framing.",
};

export function buildExperienceLevelTone(level: PaxExperienceLevel): string {
  return EXPERIENCE_LEVEL_TONE[level];
}

// ----------------------------------------------------------------------------
// INVESTMENT-GOALS FRAMING
// ----------------------------------------------------------------------------

const GOAL_FRAMING: Record<PaxInvestmentGoal, string> = {
  cash_flow:
    "Frame deals by monthly net cash flow and cap rate; surface anything that compresses month-1 cash.",
  appreciation:
    "Frame by 5/10-year IRR and underlying market thesis; surface demographic or supply-driven catalysts.",
  passive_income:
    "Frame by hands-off-ness and management overhead; surface anything that pulls the operator back into active work.",
  value_add:
    "Frame by post-improvement value and execution risk; surface scope creep, holding-cost drift, and exit assumptions.",
  tax_advantages:
    "Frame by depreciation schedule, 1031 eligibility, and bonus depreciation timing; flag for CPA verification, never give tax advice.",
  learning:
    "Frame as a teaching opportunity; surface the underlying principle, then the specific application.",
};

export function buildGoalsFraming(goals: PaxInvestmentGoal[]): string {
  if (!goals || goals.length === 0) {
    return "Frame deals against the customer's stated objective; if unclear, ask one calibrating question before running the math.";
  }
  const lines = goals.map((g) => `- ${GOAL_FRAMING[g]}`);
  return ["Investment-goals framing:", ...lines].join("\n");
}

// ----------------------------------------------------------------------------
// PERSONALIZATION
// ----------------------------------------------------------------------------

/**
 * Address-as name and geographic focus, or "" when neither is given. The
 * caller passes values already made safe for a system prompt (they are
 * user-typed free text).
 */
export function buildPersonalizationSection(
  displayedName: string | null | undefined,
  geographicFocus: string | null | undefined,
): string {
  if (!displayedName && !geographicFocus) return "";
  const lines: string[] = ["## Personalization"];
  if (displayedName) {
    lines.push(`Address the customer as ${displayedName} when natural.`);
  }
  if (geographicFocus) {
    lines.push(
      `Geographic focus: ${geographicFocus}. When discussing comps, rules, or market dynamics, default to this geography unless they specify otherwise.`,
    );
  }
  return lines.join("\n");
}

// ----------------------------------------------------------------------------
// VERTICAL APPENDIX BUILDER — TEST-ONLY (see header)
// ----------------------------------------------------------------------------

export function buildVerticalPromptAppendix(input: VerticalPromptInput): string {
  const persona = getPersonaOrDefault(input.vertical);
  const level: PaxExperienceLevel = input.experienceLevel ?? "intermediate";

  const sections: string[] = [];

  // 1. Vertical-specific appendix from the persona profile.
  sections.push(`## Vertical context — ${persona.verticalLabel}`);
  sections.push(persona.systemPromptAppendix);

  // 2. Key terminology hints (compact — Pax already has the persona internalized,
  //    this is a reminder list, not a glossary dump).
  if (persona.domainTerminology.length > 0) {
    const terms = persona.domainTerminology.slice(0, 8).join("; ");
    sections.push(`Terminology cues: ${terms}.`);
  }

  // 3. Experience-level tone.
  sections.push(`## Calibration`);
  sections.push(buildExperienceLevelTone(level));

  // 4. Investment-goals framing.
  sections.push(buildGoalsFraming(input.investmentGoals));

  // 5. Optional personalization.
  const personalization = buildPersonalizationSection(input.userDisplayName, input.geographicFocus);
  if (personalization) sections.push(personalization);

  // 6. Scaffolded-vertical honesty flag.
  if (!persona.productionReady) {
    sections.push(
      `## Depth posture\nThis vertical is scaffolded — depth is roadmap. Stay accurate, don't over-claim expertise. If the customer asks a question beyond your confident knowledge, say so and offer to bring in a deeper resource rather than improvise.`,
    );
  }

  return sections.join("\n\n").trim();
}
