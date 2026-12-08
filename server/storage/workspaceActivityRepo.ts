// Workspace activity data layer: dashboard stats, the activity log and usage
// tracking. Extracted verbatim from the god-class server/storage.ts (monolith
// wave, 2026-12-06). Methods are merged into DatabaseStorage.prototype by the
// Object.assign wiring at the bottom of server/storage.ts, so other repos'
// `this.logActivity(...)` still resolves; the public storage surface is
// unchanged (tests/unit/monolithSplitPreservesPopulation.test.ts).

import { db } from "../db";
import { eq, and, desc, count, isNull } from "drizzle-orm";
import { leads, properties, notes, activityLog, usageEvents } from "@shared/schema";

export const workspaceActivityRepo = {
  // Dashboard Stats
  async getDashboardStats(orgId: number) {
    const [leadCount] = await db.select({ count: count() }).from(leads).where(and(eq(leads.organizationId, orgId), isNull(leads.deletedAt)));
    const [propertyCount] = await db.select({ count: count() }).from(properties)
      .where(and(eq(properties.organizationId, orgId), eq(properties.status, "owned")));
    const [noteCount] = await db.select({ count: count() }).from(notes)
      .where(and(eq(notes.organizationId, orgId), eq(notes.status, "active")));
    
    // Calculate monthly revenue from active notes
    const activeNotes = await db.select().from(notes)
      .where(and(eq(notes.organizationId, orgId), eq(notes.status, "active")));
    const monthlyRevenue = activeNotes.reduce((sum, note) => sum + Number(note.monthlyPayment || 0), 0);
    
    // Get recent activity
    const recentActivity = await db.select().from(activityLog)
      .where(eq(activityLog.organizationId, orgId))
      .orderBy(desc(activityLog.createdAt))
      .limit(10);
    
    return {
      totalLeads: leadCount?.count || 0,
      activeProperties: propertyCount?.count || 0,
      activeNotes: noteCount?.count || 0,
      monthlyRevenue,
      recentActivity,
    };
  },
  // Activity Log
  async logActivity(entry: {
    organizationId: number;
    userId?: string;
    teamMemberId?: number;
    agentType?: string;
    action: string;
    entityType: string;
    entityId: number;
    description?: string;
    changes?: any;
    metadata?: any;
  }) {
    await db.insert(activityLog).values(entry);
  },
  // Usage tracking
  async trackUsage(orgId: number, eventType: string, quantity = 1, metadata?: any) {
    await db.insert(usageEvents).values({
      organizationId: orgId,
      eventType,
      quantity,
      metadata,
    });
  },
};

export type WorkspaceActivityRepo = typeof workspaceActivityRepo;
