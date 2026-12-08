/**
 * SERVER/SERVICES/PAX/PERSONACONTEXT.TS
 * ----------------------------------------------------------------------------
 * The persona part of a Pax chat system prompt — ONE function, so the two
 * chat paths (`processChat`, `processChatStream` in server/ai/executive.ts)
 * compose it identically by construction (P-13 slice 1b; desk spec
 * `p13-slice1-spec-2026-12.md` §3.4).
 *
 *   1. VOICE — `server/services/paxPersona.ts` (system A), keyed by the org.
 *      The only persona source.
 *   2. PERSONALIZATION — `buildUserScopedPromptAppendix`, from and only from
 *      the calling user's own row: experience, goals, name, area. Empty when
 *      the user has none, opted out, or has no row; never a default persona.
 *
 * The user's context is captured and withdrawn on Settings → Pax (the
 * personalization card), where entering it is the plain act of consent the
 * spec requires (§5.3). The support agent does NOT call this (§3.5): a
 * support conversation's "user" is not unambiguously the row's owner.
 *
 * Fails toward the base prompt: an appendix failure yields the voice alone.
 */
import { getOrgInvestorType, paxVerticalContext } from "../paxPersona";
import { buildUserScopedPromptAppendix } from "./userContext";
import { logger } from "../../utils/logger";

export async function composePaxPersonaContext(
  organizationId: number,
  userId: string | null,
): Promise<string> {
  const voice = paxVerticalContext(await getOrgInvestorType(organizationId));
  let appendix = "";
  try {
    appendix = await buildUserScopedPromptAppendix(userId);
  } catch (err) {
    logger.warn("[paxPersonaContext] personalization appendix failed; using voice alone", {
      organizationId,
      err: err instanceof Error ? err.message : String(err),
    });
    appendix = "";
  }
  return appendix ? `${voice}\n\n${appendix}` : voice;
}
