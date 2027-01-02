/**
 * The safety screen a customer's Pax prompt passes before any model is asked:
 * both chat routes and scheduled prompts. A screen that errors lets the prompt
 * through (the founder side does the same); a refusal carries the words the
 * customer reads.
 */
import { logger } from "../utils/logger";

type PaxPromptScreen = { allowed: true } | { allowed: false; kind: string; message: string; immutableNumber: number | null };

export async function screenPaxPrompt(organizationId: number, promptText: string): Promise<PaxPromptScreen> {
  let immutableNumber: number | null;
  try {
    const { checkPromptAgainstConstitution } = await import("./solene/preCallConstitutionalChecker");
    const guard = await checkPromptAgainstConstitution({ agentRole: "pax-customer", promptText });
    if (guard.allowed) return { allowed: true };
    immutableNumber = guard.immutableNumber ?? null;
  } catch (err) {
    logger.warn("[pax-screen] constitutional checker errored — allowing call", err instanceof Error ? err : undefined);
    return { allowed: true };
  }
  return { allowed: false, immutableNumber, ...(await refusalWords(organizationId, immutableNumber, promptText)) };
}

/** The reason and a safe alternative. Never throws: the prompt is refused either way. */
async function refusalWords(
  organizationId: number,
  immutableNumber: number | null,
  promptText: string,
): Promise<{ kind: string; message: string }> {
  try {
    const [{ customerRefusalMessage }, { countContactableLeadsForPax }] = await Promise.all([
      import("./paxRefusalCopy"),
      import("./paxAccountReads"),
    ]);
    return await customerRefusalMessage(
      organizationId,
      { immutableNumber, promptText },
      { countContactableLeads: countContactableLeadsForPax },
    );
  } catch (err) {
    logger.warn("[pax-screen] refusal wording failed — sending the plain refusal", err instanceof Error ? err : undefined);
    return {
      kind: "generic",
      message: "I can't help with that request as asked. Tell me what you're trying to get done and I'll suggest a way I can help.",
    };
  }
}
