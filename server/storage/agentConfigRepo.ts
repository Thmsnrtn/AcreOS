// Agent-config data layer: per-org agent configuration CRUD. Extracted
// verbatim from the god-class server/storage.ts (monolith wave, 2026-12-06).
// Methods are merged into DatabaseStorage.prototype by the Object.assign
// wiring at the bottom of server/storage.ts; the public storage surface is
// unchanged (tests/unit/monolithSplitPreservesPopulation.test.ts).

import { db } from "../db";
import { eq, and } from "drizzle-orm";
import { agentConfigs, type InsertAgentConfig } from "@shared/schema";
import { clock } from "../utils/clock";

export const agentConfigRepo = {
  // Agent Configs
  async getAgentConfigs(orgId: number) {
    return await db.select().from(agentConfigs)
      .where(eq(agentConfigs.organizationId, orgId));
  },
  async getAgentConfig(orgId: number, id: number) {
    const [config] = await db.select().from(agentConfigs)
      .where(and(eq(agentConfigs.organizationId, orgId), eq(agentConfigs.id, id)));
    return config;
  },
  async createAgentConfig(config: InsertAgentConfig) {
    const [newConfig] = await db.insert(agentConfigs).values(config).returning();
    return newConfig;
  },
  async updateAgentConfig(id: number, updates: Partial<InsertAgentConfig>, organizationId?: number) {
    const conditions = [eq(agentConfigs.id, id)];
    if (organizationId) conditions.push(eq(agentConfigs.organizationId, organizationId));
    const [updated] = await db.update(agentConfigs)
      .set({ ...updates, updatedAt: clock.now() })
      .where(and(...conditions))
      .returning();
    return updated;
  },
};

export type AgentConfigRepo = typeof agentConfigRepo;
