// AI command-center data layer: agent profiles, tool definitions, execution
// runs, memory, and conversations + messages. Extracted from the god-class
// server/storage.ts in the storage refactor. Methods are merged into
// DatabaseStorage.prototype at construction time; `this` refers to the full
// DatabaseStorage instance.

import { and, desc, eq, ilike, inArray } from "drizzle-orm";
import { omitProtectedFields } from "../utils/updatePayload";
import { db } from "../db";
import { forOrg } from "../utils/orgScopedDb";
import {
  aiAgentProfiles,
  aiToolDefinitions,
  aiExecutionRuns,
  aiMemory,
  aiConversations,
  aiMessages,
  type AiExecutionRun,
  type InsertAiExecutionRun,
  type InsertAiMemory,
} from "@shared/schema";
import type { DatabaseStorage } from "../storage";
import { assertWritablePatch } from "../utils/patch";
import { clock } from "../utils/clock";

export const aiRepo = {
  // AI Agent Profiles
  async getAiAgentProfiles(this: DatabaseStorage) {
    return await db.select().from(aiAgentProfiles).where(eq(aiAgentProfiles.isActive, true));
  },

  async getAiAgentProfile(this: DatabaseStorage, role: string) {
    const [profile] = await db.select().from(aiAgentProfiles)
      .where(and(eq(aiAgentProfiles.role, role), eq(aiAgentProfiles.isActive, true)));
    return profile;
  },

  // AI Tool Definitions
  async getAiToolDefinitions(this: DatabaseStorage) {
    return await db.select().from(aiToolDefinitions);
  },

  async getAiToolsByRole(this: DatabaseStorage, role: string) {
    const tools = await db.select().from(aiToolDefinitions);
    return tools.filter(tool =>
      tool.agentRoles === null || tool.agentRoles.includes(role)
    );
  },

  // AI Execution Runs
  async getAiExecutionRuns(this: DatabaseStorage, orgId: number) {
    return await db.select().from(aiExecutionRuns)
      .where(eq(aiExecutionRuns.organizationId, orgId))
      .orderBy(desc(aiExecutionRuns.startedAt));
  },

  async createAiExecutionRun(this: DatabaseStorage, run: InsertAiExecutionRun) {
    const [newRun] = await db.insert(aiExecutionRuns).values(run).returning();
    return newRun;
  },

  async updateAiExecutionRun(this: DatabaseStorage, id: number, updates: Partial<AiExecutionRun>, organizationId?: number) {
    const conditions = [eq(aiExecutionRuns.id, id)];
    if (organizationId) conditions.push(eq(aiExecutionRuns.organizationId, organizationId));
    const [updated] = await db.update(aiExecutionRuns)
      .set(assertWritablePatch(updates, "ai_execution_runs.updateAiExecutionRun"))
      .where(and(...conditions))
      .returning();
    return updated;
  },

  // AI Memory
  async getAiMemory(this: DatabaseStorage, orgId: number) {
    return await db.select().from(aiMemory)
      .where(eq(aiMemory.organizationId, orgId))
      .orderBy(desc(aiMemory.createdAt));
  },

  async createAiMemory(this: DatabaseStorage, memory: InsertAiMemory) {
    const [newMemory] = await db.insert(aiMemory).values(memory).returning();
    return newMemory;
  },

  async deleteAiMemory(this: DatabaseStorage, id: number, organizationId?: number) {
    const conditions = [eq(aiMemory.id, id)];
    if (organizationId) conditions.push(eq(aiMemory.organizationId, organizationId));
    await db.delete(aiMemory).where(and(...conditions));
  },

  // AI Conversations (Command Center)
  //
  // A Pax conversation is private to the person who had it, owners included
  // (2026-12-21, following the founder ruling that Pax's memory is each
  // person's own). A reply is stored with the full tool RESULTS, so an
  // org-wide read handed one person's finance and tenant answers to everyone
  // on the team. Every method here therefore takes the organization AND the
  // person, and applies both before a row leaves it; another member's conversation
  // id finds nothing, exactly like an id that does not exist.
  //
  // `user_id` is NOT NULL, but some rows carry a name that is no person:
  // "pax_subagent" (a helper Pax started) and "unknown". No signed-in user has
  // those ids, so no customer read returns them.
  async getAiConversations(this: DatabaseStorage, orgId: number, userId: string, titleQuery?: string) {
    const rows = db.select().from(aiConversations)
      .where(and(
        eq(aiConversations.organizationId, orgId),
        eq(aiConversations.userId, userId),
        titleQuery ? ilike(aiConversations.title, `%${titleQuery}%`) : undefined,
      ))
      .orderBy(desc(aiConversations.updatedAt));
    return titleQuery ? await rows.limit(30) : await rows;
  },

  async getAiConversation(this: DatabaseStorage, organizationId: number, userId: string, id: number) {
    // Tier 1F: org-scoped by construction; then the person, before the row leaves.
    const conversation = await forOrg(organizationId).findById(aiConversations, id);
    return conversation?.userId === userId ? conversation : undefined;
  },

  async createAiConversation(this: DatabaseStorage, conv: { organizationId: number; userId: string; title: string; agentRole: string }) {
    const [newConv] = await db.insert(aiConversations).values(conv).returning();
    return newConv;
  },

  async updateAiConversation(this: DatabaseStorage, organizationId: number, userId: string, id: number, updates: { title?: string }) {
    const [updated] = await db.update(aiConversations)
      .set({ ...omitProtectedFields(updates), updatedAt: clock.now() })
      .where(and(
        eq(aiConversations.id, id),
        eq(aiConversations.organizationId, organizationId),
        eq(aiConversations.userId, userId),
      ))
      .returning();
    return updated;
  },

  /** Returns whether a conversation of this person was there to delete. */
  async deleteAiConversation(this: DatabaseStorage, organizationId: number, userId: string, id: number): Promise<boolean> {
    // The messages go with it: ai_messages.conversation_id is ON DELETE CASCADE.
    // They are also deleted by name first, through the same ownership test.
    const mine = db.select({ id: aiConversations.id })
      .from(aiConversations)
      .where(and(
        eq(aiConversations.id, id),
        eq(aiConversations.organizationId, organizationId),
        eq(aiConversations.userId, userId),
      ));
    await db.delete(aiMessages).where(inArray(aiMessages.conversationId, mine));
    const deleted = await db.delete(aiConversations)
      .where(and(
        eq(aiConversations.id, id),
        eq(aiConversations.organizationId, organizationId),
        eq(aiConversations.userId, userId),
      ))
      .returning({ id: aiConversations.id });
    return deleted.length > 0;
  },

  // ai_messages carries no organization or user column; the conversation is
  // the owner, so the read is constrained to this person's conversation in
  // the same statement.
  async getAiMessages(this: DatabaseStorage, organizationId: number, userId: string, conversationId: number) {
    const mine = db.select({ id: aiConversations.id })
      .from(aiConversations)
      .where(and(
        eq(aiConversations.id, conversationId),
        eq(aiConversations.organizationId, organizationId),
        eq(aiConversations.userId, userId),
      ));
    return await db.select().from(aiMessages)
      .where(and(
        eq(aiMessages.conversationId, conversationId),
        inArray(aiMessages.conversationId, mine),
      ))
      .orderBy(aiMessages.createdAt);
  },

  async createAiMessage(this: DatabaseStorage, message: { conversationId: number; role: string; content: string; toolCalls?: any[]; mentionedEntities?: any[]; thinkingContent?: string }) {
    const [newMessage] = await db.insert(aiMessages).values(message).returning();
    return newMessage;
  },
};

export type AiRepo = typeof aiRepo;
