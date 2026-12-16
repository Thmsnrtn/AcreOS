/**
 * A model may run only the tools it was offered.
 *
 * Every Pax loop narrows what it OFFERS the model: the main chat by agent role
 * (and drops land-knowledge retrieval when its flag is off), each VA agent to
 * its own short list. Until 2026-12-16 the main chat and the VA agents enforced
 * that narrowing only at the offer. Their loops handed whatever name the model
 * returned to `executeTool`, which runs anything in the catalog. A model naming
 * a tool it was never shown, from training or from text it read, ran it. The
 * support resolver had the same shape and was cured on 2026-12-08
 * (`supportResolverRunsOnlyItsScope.test.ts`); this is the cure for the rest.
 *
 * Each dispatch reads, in one expression:
 *
 *   refuseUnofferedTool(offeredTools, name, org.id) ?? await executeTool(name, …)
 *
 * so `executeTool` stays the call at the site (the gates that follow the chat
 * into the tool catalog keep reading it) and runs only when the refusal is null.
 * The permission ladder, the org's Pax controls and the approval kernel still
 * run inside `executeTool`. This is the boundary before them: the scope a loop
 * was given is the scope it acts in.
 *
 * Population and parse gate: `tests/unit/paxDispatchesOnlyOfferedTools.test.ts`.
 */
import { toolRefusal } from "@shared/refusal/plainRefusal";
import { logger } from "../utils/logger";

/** The tool names a loop actually sent to the model, read off that list. */
export function offeredToolNames(
  tools: ReadonlyArray<{ function?: { name?: string } | null }> | undefined,
): ReadonlySet<string> {
  const names = new Set<string>();
  for (const t of tools ?? []) {
    const name = t?.function?.name;
    if (typeof name === "string" && name.length > 0) names.add(name);
  }
  return names;
}

/**
 * Null when `toolName` was offered on this turn, so the caller dispatches it.
 * Otherwise the standard refusal to hand the model in its place: the tool does
 * not run, and the model is told it did not.
 */
export function refuseUnofferedTool(
  offered: ReadonlySet<string>,
  toolName: string,
  orgId: number,
): ReturnType<typeof toolRefusal> | null {
  if (offered.has(toolName)) return null;
  logger.warn("[refuseUnofferedTool] tool outside this loop's offer refused", {
    orgId,
    metadata: { toolName },
  });
  return toolRefusal({
    what: "That tool did not run",
    why: "It is not one of the tools this conversation was given",
    unlock: "Use one of the tools you were given, or tell the person what you would need",
  });
}
