/**
 * One reader for what Pax has learned about a person's preferences (RW-P2 M-2,
 * 2026-12-21).
 *
 * Preferences are written to two stores:
 *   - `pax_memory`, per org AND per person: the support agent, buyer matching,
 *     Pax learning and the memory triggers write `memoryType = "preference"`
 *     here, with an optional `expiresAt`;
 *   - `agent_memory`, per org: the core agents' remembered facts.
 * The chat's prompt read only `agent_memory`, and took the org's top 50 rows of
 * ALL types by usage before filtering for preferences. So a preference a person
 * gave Pax in support never reached Pax in chat, and the org-level ones could
 * be crowded out by other memory types.
 *
 * This module is the one place a Pax prompt reads preference memory. It is
 * org-pinned on both stores, reads `pax_memory` only for the person in the
 * conversation, skips expired rows, filters by type IN the query, and wraps
 * the remembered text in the untrusted envelope: these values are
 * customer-originated text arriving in the system prompt.
 *
 * It is also the one place Pax RECALLS facts (`recall_facts`), and that read
 * is user-scoped (founder ruling 2026-12-21): a recall returns the asking
 * person's own memory and never another person's `pax_memory`, whatever the
 * category, support history included. With no person asking, it returns
 * nothing.
 *
 * `tests/unit/paxMemoryReadsAreCanonical.test.ts` holds every prompt-building
 * read of the memory tables under `server/ai/**` and `server/services/pax/**`
 * to this module (and the two other registered readers).
 */
import { and, desc, eq, gt, ilike, isNull, or, type SQL } from "drizzle-orm";
import { agentMemory, paxMemory } from "@shared/schema";
import { db } from "../../db";
import { wrapUntrusted } from "../../ai/untrustedEnvelope";
import { clock } from "../../utils/clock";
import { logger } from "../../utils/logger";

/** The memory type both stores use for a preference. */
const PREFERENCE_MEMORY_TYPE = "preference";

/** At most this many preferences from each store reach one prompt. */
const PREFERENCE_RECALL_LIMIT = 25;

interface RecalledPreference {
  store: "pax_memory" | "agent_memory";
  key: string;
  /** The remembered text, unwrapped. Callers that build prompts use the block below. */
  text: string;
}

function describeValue(value: unknown): string {
  if (value && typeof value === "object") {
    const v = value as { summary?: unknown; details?: unknown };
    const summary = typeof v.summary === "string" ? v.summary.trim() : "";
    const details = v.details !== undefined && v.details !== null ? JSON.stringify(v.details) : "";
    if (summary && details) return `${summary} ${details}`;
    if (summary) return summary;
  }
  return JSON.stringify(value ?? null);
}

/**
 * The preferences Pax remembers for this person in this org: their own
 * (`pax_memory`, unexpired) first, then the org's (`agent_memory`).
 */
async function recallPreferences(input: {
  organizationId: number;
  userId: string | null | undefined;
}): Promise<RecalledPreference[]> {
  const out: RecalledPreference[] = [];

  if (input.userId) {
    const now = clock.now();
    const personal = await db
      .select({ key: paxMemory.key, value: paxMemory.value })
      .from(paxMemory)
      .where(
        and(
          eq(paxMemory.organizationId, input.organizationId),
          eq(paxMemory.userId, input.userId),
          eq(paxMemory.memoryType, PREFERENCE_MEMORY_TYPE),
          or(isNull(paxMemory.expiresAt), gt(paxMemory.expiresAt, now)),
        ),
      )
      .orderBy(desc(paxMemory.importance), desc(paxMemory.updatedAt))
      .limit(PREFERENCE_RECALL_LIMIT);
    for (const row of personal) {
      out.push({ store: "pax_memory", key: row.key, text: describeValue(row.value) });
    }
  }

  const org = await db
    .select({ key: agentMemory.key, value: agentMemory.value })
    .from(agentMemory)
    .where(
      and(
        eq(agentMemory.organizationId, input.organizationId),
        eq(agentMemory.memoryType, PREFERENCE_MEMORY_TYPE),
      ),
    )
    .orderBy(desc(agentMemory.usageCount), desc(agentMemory.createdAt))
    .limit(PREFERENCE_RECALL_LIMIT);
  for (const row of org) {
    out.push({ store: "agent_memory", key: row.key, text: describeValue(row.value) });
  }

  return out;
}

/**
 * The preference block for a Pax system prompt, or "" when nothing is
 * remembered. Never throws: a chat turn is never failed over memory.
 */
export async function buildPreferencePromptBlock(input: {
  organizationId: number;
  userId: string | null | undefined;
}): Promise<string> {
  try {
    const prefs = await recallPreferences(input);
    if (prefs.length === 0) return "";
    const lines = prefs.map((p) => `- ${p.key}: ${p.text}`).join("\n");
    return `\n\n--- USER PREFERENCES (learned from past interactions) ---\n${wrapUntrusted(lines, "memory:preferences")}\n--- END USER PREFERENCES ---`;
  } catch (err) {
    logger.warn("[paxMemoryRecall] preference recall failed; answering without it", {
      metadata: {
        organizationId: input.organizationId,
        error: err instanceof Error ? err.message : String(err),
      },
    });
    return "";
  }
}

/** At most this many facts come back from one recall. */
const FACT_RECALL_MAX = 50;

/**
 * The asking person's own remembered facts, newest first, unexpired.
 * Never another person's rows: the read is pinned to this org AND this user.
 */
export async function recallFacts(input: {
  organizationId: number;
  userId: string | null | undefined;
  category?: string;
  query?: string;
  limit?: number;
}): Promise<Array<{ category: string; fact: string; remembered: Date | null }>> {
  if (!input.userId) return [];
  const now = clock.now();
  const conditions: SQL[] = [
    eq(paxMemory.organizationId, input.organizationId),
    eq(paxMemory.userId, input.userId),
    or(isNull(paxMemory.expiresAt), gt(paxMemory.expiresAt, now))!,
  ];
  if (input.category) conditions.push(eq(paxMemory.memoryType, input.category));
  if (input.query) conditions.push(ilike(paxMemory.key, `%${input.query}%`));
  const limit = Math.min(Math.max(1, Math.floor(input.limit ?? 10)), FACT_RECALL_MAX);
  const rows = await db
    .select({ memoryType: paxMemory.memoryType, key: paxMemory.key, value: paxMemory.value, createdAt: paxMemory.createdAt })
    .from(paxMemory)
    .where(and(...conditions))
    // Newest first: ascending order with a limit returned the OLDEST facts.
    .orderBy(desc(paxMemory.updatedAt), desc(paxMemory.id))
    .limit(limit);
  return rows.map((r) => ({
    category: r.memoryType,
    fact: ((r.value as { content?: unknown } | null)?.content as string | undefined) || r.key,
    remembered: r.createdAt,
  }));
}
