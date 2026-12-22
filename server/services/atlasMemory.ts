/**
 * Atlas Episodic Memory System
 *
 * After each Atlas conversation, extract key facts and store them in the
 * agentMemory table. Future conversations inject relevant memories into
 * the system prompt context, giving Atlas persistent cross-session knowledge.
 *
 * Memory types:
 *   fact        — concrete facts about leads, deals, sellers, markets
 *   preference  — user investment preferences and operating style
 *   pattern     — recurring patterns observed across deals
 *   goal        — stated goals and targets
 *   warning     — important warnings to remember (e.g., "don't contact John on Mondays")
 */

import { db } from "../db";
import { agentMemory, paxMemory } from "@shared/schema";
import { eq, and, desc, gte, sql } from "drizzle-orm";
import { logger } from "../utils/logger";
import { clock } from "../utils/clock";

import { meteredChatCompletion } from "./aiSpendGuard";
export type MemoryType = 'fact' | 'preference' | 'pattern' | 'goal' | 'warning';

export interface MemoryEntry {
  agentType: string;
  memoryType: MemoryType;
  key: string;
  value: Record<string, any>;
  confidence?: number;
}

export interface ExtractedMemory {
  type: MemoryType;
  key: string;
  value: Record<string, any>;
  confidence: number;
}

/**
 * Store a memory entry for an organization.
 * If a memory with the same key already exists, upsert it with higher confidence.
 */
export async function storeMemory(
  organizationId: number,
  entry: MemoryEntry
): Promise<void> {
  const existing = await db
    .select()
    .from(agentMemory)
    .where(
      and(
        eq(agentMemory.organizationId, organizationId),
        eq(agentMemory.agentType, entry.agentType),
        eq(agentMemory.key, entry.key)
      )
    )
    .limit(1);

  if (existing.length > 0) {
    // Increase confidence on repeated observation (Bayesian-style update)
    const prev = parseFloat(existing[0].confidence ?? '0.5');
    const newConfidence = Math.min(0.99, prev + (1 - prev) * 0.3);
    await db
      .update(agentMemory)
      .set({
        value: entry.value,
        confidence: String(newConfidence),
        usageCount: (existing[0].usageCount || 0) + 1,
        lastUsedAt: clock.now(),
      })
      .where(and(eq(agentMemory.id, existing[0].id), eq(agentMemory.organizationId, organizationId)));
  } else {
    await db.insert(agentMemory).values({
      organizationId,
      agentType: entry.agentType,
      memoryType: entry.memoryType,
      key: entry.key,
      value: entry.value,
      confidence: String(entry.confidence ?? 0.7),
    });
  }
}

/**
 * Retrieve relevant memories for context injection.
 * Returns up to `limit` memories, ordered by confidence + recency.
 */
export async function getRelevantMemories(
  organizationId: number,
  agentType: string = 'atlas',
  limit: number = 15
): Promise<Array<{ type: MemoryType; key: string; value: Record<string, any>; confidence: number }>> {
  const memories = await db
    .select()
    .from(agentMemory)
    .where(
      and(
        eq(agentMemory.organizationId, organizationId),
        eq(agentMemory.agentType, agentType)
      )
    )
    .orderBy(desc(agentMemory.confidence), desc(agentMemory.lastUsedAt))
    .limit(limit);

  return memories.map(m => ({
    type: m.memoryType as MemoryType,
    key: m.key,
    value: m.value as Record<string, any>,
    confidence: parseFloat(m.confidence ?? '0.5'),
  }));
}

/**
 * Format memories into a concise context string for injection into the system prompt.
 */
export function formatMemoriesForContext(
  memories: Array<{ type: MemoryType; key: string; value: Record<string, any>; confidence: number }>
): string {
  if (memories.length === 0) return '';

  const groups: Record<MemoryType, string[]> = {
    fact: [],
    preference: [],
    pattern: [],
    goal: [],
    warning: [],
  };

  for (const m of memories) {
    const desc = m.value.summary || m.value.description || JSON.stringify(m.value);
    groups[m.type].push(`• ${m.key}: ${desc}`);
  }

  const sections: string[] = [];
  if (groups.warning.length) sections.push(`⚠️ IMPORTANT NOTES:\n${groups.warning.join('\n')}`);
  if (groups.goal.length) sections.push(`🎯 INVESTOR GOALS:\n${groups.goal.join('\n')}`);
  if (groups.preference.length) sections.push(`📋 PREFERENCES:\n${groups.preference.join('\n')}`);
  if (groups.fact.length) sections.push(`💡 KNOWN FACTS:\n${groups.fact.join('\n')}`);
  if (groups.pattern.length) sections.push(`📊 OBSERVED PATTERNS:\n${groups.pattern.join('\n')}`);

  if (sections.length === 0) return '';

  return `\n\n--- ATLAS MEMORY (Persistent Cross-Session Context) ---\n${sections.join('\n\n')}\n--- END MEMORY ---\n`;
}

/**
 * Extract memories from a completed conversation using a structured prompt.
 * Call this after a conversation ends to update the memory bank.
 *
 * Returns extracted memories that should be stored.
 */
export async function extractMemoriesFromConversation(
  messages: Array<{ role: string; content: string }>,
  openaiClient: { chat: { completions: { create: (opts: any) => Promise<any> } } },
  organizationId: number | null = null,
): Promise<ExtractedMemory[]> {
  if (messages.length < 2) return [];

  // Summarize last ~10 messages to avoid token overflow
  const recentMessages = messages.slice(-10);
  const conversationText = recentMessages
    .filter(m => m.role !== 'system')
    .map(m => `${m.role.toUpperCase()}: ${m.content.slice(0, 500)}`)
    .join('\n');

  const extractionPrompt = `You are analyzing a conversation between a real estate professional and their AI assistant (Atlas).

Extract any persistent facts, preferences, goals, patterns, or warnings that would be valuable to remember for FUTURE conversations.

Focus on:
- Investment preferences (deal size, geography, land type, seller type)
- Stated goals and targets (revenue goals, volume goals, timeline)
- Specific seller details that are important to remember
- Patterns in how they do business
- Important warnings ("don't call before 10am", "seller wants to use own title company")
- Market insights specific to their counties

Return ONLY a JSON array of memory objects. Empty array if nothing important.
Each object: { "type": "fact|preference|pattern|goal|warning", "key": "short identifier", "value": {"summary": "concise description"}, "confidence": 0.0-1.0 }

CONVERSATION:
${conversationText}

EXTRACTED MEMORIES (JSON array only, no other text):`;

  try {
    const response = await meteredChatCompletion(openaiClient, {
      // Deliberately the cheap model, not the conversation's — extraction is a
      // restatement task and a Scale org's Opus turn must not drag its memory
      // pass up with it. Prefixed because the injected client is the one
      // ai/executive.ts got from the router, i.e. OpenRouter, which 404s the
      // bare OpenAI name. The client is a parameter and the model is a literal,
      // so the two can drift; if this ever needs to follow the caller's
      // provider, thread the id in beside the client rather than guessing here.
      model: 'openai/gpt-4o-mini',
      messages: [{ role: 'user', content: extractionPrompt }],
      temperature: 0.1,
      max_tokens: 1000,
      response_format: { type: 'json_object' },
    }, { taskType: "atlas_memory", orgId: organizationId, origin: "background" });

    const raw = response.choices?.[0]?.message?.content || '{"memories":[]}';
    const parsed = JSON.parse(raw);
    const memoriesArray = Array.isArray(parsed) ? parsed : (parsed.memories || []);

    return memoriesArray.filter((m: any) =>
      m && typeof m.type === 'string' && typeof m.key === 'string' && m.value
    ).slice(0, 10); // Max 10 memories per conversation
  } catch (err: any) {
    logger.warn('[AtlasMemory] Failed to extract memories', { metadata: { detail: err.message } });
    return [];
  }
}

/** Marks a memory taken from a conversation, so an update never overwrites one the person asked Pax to keep. */
const LEARNED_FROM = "conversation";

/**
 * Process end-of-conversation memory extraction and storage.
 *
 * What is learned from a conversation belongs to the person who had it: it is
 * written to `pax_memory` under them, and read back only for them
 * (services/pax/memoryRecall.ts). It used to go to `agent_memory`, which has no
 * person on it and is read for everyone in the organization, so a line out of
 * one person's private chat reached every teammate's prompt. With no person
 * behind the conversation there is no one to remember it for: nothing is
 * extracted or stored.
 */
export async function processConversationMemories(
  organizationId: number,
  personUserId: string | null | undefined,
  messages: Array<{ role: string; content: string }>,
  openaiClient: any,
): Promise<number> {
  if (!personUserId) return 0;
  try {
    const extracted = await extractMemoriesFromConversation(messages, openaiClient, organizationId);

    for (const memory of extracted) {
      const now = clock.now();
      const summary = String(memory.value.summary ?? memory.value.description ?? memory.key);
      // `content` is what recall_facts reads; the preference block reads `summary`.
      const value: { summary: string } & Record<string, unknown> = { ...memory.value, summary, content: summary, learnedFrom: LEARNED_FROM };
      const learned = {
        memoryType: memory.type,
        value,
        importance: Math.min(10, Math.max(1, Math.round((Number(memory.confidence) || 0.5) * 10))),
        updatedAt: now,
      };
      const sameMemory = and(
        eq(paxMemory.organizationId, organizationId),
        eq(paxMemory.userId, personUserId),
        eq(paxMemory.key, memory.key),
        sql`${paxMemory.value}->>'learnedFrom' = ${LEARNED_FROM}`,
      );
      const updated = await db.update(paxMemory).set(learned).where(sameMemory).returning({ id: paxMemory.id });
      if (updated.length === 0) {
        await db.insert(paxMemory).values({
          organizationId,
          userId: personUserId,
          key: memory.key,
          ...learned,
        });
      }
    }

    logger.info(`[AtlasMemory] Stored ${extracted.length} memories for one person in org ${organizationId}`);
    return extracted.length;
  } catch (err: any) {
    logger.error('[AtlasMemory] processConversationMemories failed', err);
    return 0;
  }
}

/**
 * Manually add a memory (e.g., from user settings or explicit "Remember that..." command).
 */
export async function manuallyAddMemory(
  organizationId: number,
  type: MemoryType,
  key: string,
  summary: string,
  agentType: string = 'atlas'
): Promise<void> {
  await storeMemory(organizationId, {
    agentType,
    memoryType: type,
    key,
    value: { summary, addedAt: clock.now().toISOString(), manual: true },
    confidence: 0.95, // High confidence for manual entries
  });
}

/**
 * Delete a specific memory by key.
 */
export async function deleteMemory(
  organizationId: number,
  key: string,
  agentType: string = 'atlas'
): Promise<boolean> {
  const result = await db
    .delete(agentMemory)
    .where(
      and(
        eq(agentMemory.organizationId, organizationId),
        eq(agentMemory.agentType, agentType),
        eq(agentMemory.key, key)
      )
    )
    .returning({ id: agentMemory.id });

  return result.length > 0;
}

/**
 * Get all memories for management/display.
 */
export async function getAllMemories(
  organizationId: number,
  agentType: string = 'atlas'
): Promise<Array<{ id: number; type: string; key: string; value: Record<string, any>; confidence: number; usageCount: number; createdAt: Date | null }>> {
  const memories = await db
    .select()
    .from(agentMemory)
    .where(
      and(
        eq(agentMemory.organizationId, organizationId),
        eq(agentMemory.agentType, agentType)
      )
    )
    .orderBy(desc(agentMemory.createdAt));

  return memories.map(m => ({
    id: m.id,
    type: m.memoryType,
    key: m.key,
    value: m.value as Record<string, any>,
    confidence: parseFloat(m.confidence ?? '0.5'),
    usageCount: m.usageCount || 0,
    createdAt: m.createdAt,
  }));
}
