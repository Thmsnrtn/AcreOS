// Workspace activity data layer: dashboard stats, the activity log and usage
// tracking. Extracted verbatim from the god-class server/storage.ts (monolith
// wave, 2026-12-06). Methods are merged into DatabaseStorage.prototype by the
// Object.assign wiring at the bottom of server/storage.ts, so other repos'
// `this.logActivity(...)` still resolves; the public storage surface is
// unchanged (tests/unit/monolithSplitPreservesPopulation.test.ts).

import { db } from "../db";
import { eq, and, desc, count, inArray, isNull, ne, or } from "drizzle-orm";
import { leads, properties, notes, activityLog, usageEvents } from "@shared/schema";
import {
  acquiredNotes,
  notePayments as acquiredNotePayments,
  SELLER_FINANCE_BOOK_ID,
} from "@shared/schema/notes-vertical";
import { summarizeAcquiredBook } from "../services/finance/acquiredBook";
import { clock } from "../utils/clock";
import { orgToday } from "../utils/orgToday";
import { liveNote } from "./liveNotes";
import { openNote } from "./openNotes";
import { inLeadScope, type AssignedLeadScope } from "./leadScope";
import type { LeadViewer } from "../services/noticeLeadScope";

/** Activity about a lead outside the scope is left out (its description names the lead). */
export function activityInLeadScope(orgId: number, leadScope: AssignedLeadScope | undefined) {
  if (!leadScope) return undefined;
  return or(
    ne(activityLog.entityType, "lead"),
    inArray(
      activityLog.entityId,
      db.select({ id: leads.id }).from(leads).where(and(eq(leads.organizationId, orgId), isNull(leads.deletedAt), inLeadScope(leadScope))),
    ),
  );
}

export const workspaceActivityRepo = {
  // Dashboard Stats. A `viewer` limited to their assigned leads gets their own
  // lead count, and the activity they may see.
  async getDashboardStats(orgId: number, viewer: LeadViewer = {}) {
    const leadScope = viewer.scope;
    const [leadCount] = await db.select({ count: count() }).from(leads).where(and(eq(leads.organizationId, orgId), isNull(leads.deletedAt), inLeadScope(leadScope)));
    const [propertyCount] = await db.select({ count: count() }).from(properties)
      .where(and(eq(properties.organizationId, orgId), eq(properties.status, "owned")));
    const [noteCount] = await db.select({ count: count() }).from(notes)
      .where(and(eq(notes.organizationId, orgId), openNote(), liveNote()));
    
    // Calculate monthly revenue from active notes
    const activeNotes = await db.select().from(notes)
      .where(and(eq(notes.organizationId, orgId), openNote(), liveNote()));
    const monthlyRevenue = activeNotes.reduce((sum, note) => sum + Number(note.monthlyPayment || 0), 0);
    
    // Get recent activity
    // Lazy: the rule reads through storage, which this file is part of.
    const recentActivity = leadScope
      ? await (await import("../services/activityForViewer")).activityForViewer(orgId, viewer, { limit: 10 })
      : await db.select().from(activityLog)
          .where(eq(activityLog.organizationId, orgId))
          .orderBy(desc(activityLog.createdAt))
          .limit(10);
    
    // H-DEF-4: the acquired book joins the dashboard stats, labelled as its
    // own book. The hybrid walk found this surface serviced-only, so an org
    // whose notes were bought rather than originated read "0 active notes"
    // to Pax (get_dashboard_stats / get_dashboard_stats_view return this
    // object). The top-level note figures stay the seller-finance book,
    // unchanged for existing readers; `byBook` restates them under their
    // label beside the acquired book, computed by the same summarizer
    // GET /api/finance/portfolio-summary uses. The books are never merged
    // into one unlabelled number (they differ in money representation and
    // id type).
    const acquiredRows = await db.select().from(acquiredNotes).where(eq(acquiredNotes.organizationId, orgId));
    const acquiredPayments = await db.select().from(acquiredNotePayments).where(eq(acquiredNotePayments.organizationId, orgId));
    const acquired = summarizeAcquiredBook(acquiredRows, acquiredPayments, clock.now(), await orgToday(orgId));

    return {
      totalLeads: leadCount?.count || 0,
      activeProperties: propertyCount?.count || 0,
      activeNotes: noteCount?.count || 0,
      monthlyRevenue,
      byBook: {
        sellerFinance: {
          book: SELLER_FINANCE_BOOK_ID,
          activeNotes: noteCount?.count || 0,
          monthlyRevenue,
        },
        acquired: {
          book: acquired.book,
          totalNotes: acquired.totalNotes,
          activeNotes: acquired.activeNotes,
          totalPortfolioValue: acquired.totalPortfolioValue,
          totalMonthlyPayment: acquired.totalMonthlyPayment,
          delinquentCount: acquired.delinquentCount,
          undeterminableCount: acquired.undeterminableCount,
        },
      },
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
  /** Returns the id of the row written. */
  async trackUsage(
    orgId: number,
    eventType: string,
    quantity = 1,
    metadata?: Record<string, unknown>,
    executor: Pick<typeof db, "insert"> = db,
  ): Promise<number> {
    const [row] = await executor
      .insert(usageEvents)
      .values({ organizationId: orgId, eventType, quantity, metadata })
      .returning({ id: usageEvents.id });
    return row.id;
  },
};

export type WorkspaceActivityRepo = typeof workspaceActivityRepo;
