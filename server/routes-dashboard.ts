import type { Express } from "express";
import { storage, db } from "./storage";
import { z } from "zod";
import { and, eq, notInArray, sql, isNull } from "drizzle-orm";
import { leads, deals, properties, payments, notes, activityLog, goals, insertGoalSchema } from "@shared/schema";
import { countedPayment } from "./storage/countedPayments";
import { gte, lte, count as sqlCount } from "drizzle-orm";
import { isAuthenticated } from "./auth";
import { getOrCreateOrg } from "./middleware/getOrCreateOrg";
import { runPortfolioHealthJob, getActiveAlerts, dismissAlert, alertIsHidden } from "./services/portfolioHealth";
import { logger } from "./utils/logger";
import { Errors } from "./utils/errors";
import { leadViewerForRequest } from "./utils/assignedLeadScope";

import { TERMINAL_LEAD_STATUSES } from "@shared/lifecycle/pipeline-status";
import { clock } from "./utils/clock";
import { buildPaxPriorities } from "./services/today/paxPriorities";
import { routeParam } from "./utils/routeParams";
import { liveNote } from "./storage/liveNotes";
import { openNote } from "./storage/openNotes";
const serverStartTime = clock.nowMs();

export function registerDashboardRoutes(app: Express): void {
  const api = app;

  // DASHBOARD
  // ============================================
  
  // GET /api/dashboard/stats lives in server/routes.ts:1076 — the single code
  // path, identical except for a 30-second per-org cache. This uncached
  // duplicate has been unreachable since that cache was added. Do not re-add it.

  // Real monthly aggregates for the dashboard sparklines.
  // Returns chronologically-ordered arrays (oldest -> newest) covering
  // the requested window (default 6 months, max 24). Empty/zero buckets
  // are returned as 0 — the client should NOT synthesize fake shape on
  // top. If the org has no history, the response is all zeros.
  api.get("/api/dashboard/sparklines", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const monthsRaw = Number(req.query.months ?? 6);
      const months = Math.min(24, Math.max(1, Number.isFinite(monthsRaw) ? Math.floor(monthsRaw) : 6));

      const now = clock.now();
      // Build [start, end) for each month, oldest first.
      const buckets: { start: Date; end: Date; month: string }[] = [];
      for (let i = months - 1; i >= 0; i--) {
        const start = new Date(now.getFullYear(), now.getMonth() - i, 1);
        const end = new Date(now.getFullYear(), now.getMonth() - i + 1, 1);
        const month = `${start.getFullYear()}-${String(start.getMonth() + 1).padStart(2, "0")}`;
        buckets.push({ start, end, month });
      }

      const windowStart = buckets[0].start;
      const windowEnd = buckets[buckets.length - 1].end;

      // Pull only what we need from the window. payments.paymentDate
      // gives us "revenue earned in month X". For pipeline we use deals
      // whose offerDate (fallback createdAt) falls in the month and which
      // were active (not closed/cancelled at end of month) — to keep
      // this fast we just sum offer amount of deals created in-month.
      const [paymentsRows, dealsRows] = await Promise.all([
        db
          .select({
            paymentDate: payments.paymentDate,
            amount: payments.amount,
          })
          .from(payments)
          .where(and(
            eq(payments.organizationId, org.id),
            countedPayment(),
            gte(payments.paymentDate, windowStart),
            lte(payments.paymentDate, windowEnd),
          )),
        db
          .select({
            createdAt: deals.createdAt,
            offerDate: deals.offerDate,
            offerAmount: deals.offerAmount,
            acceptedAmount: deals.acceptedAmount,
            status: deals.status,
          })
          .from(deals)
          .where(eq(deals.organizationId, org.id)),
      ]);

      const revenue = buckets.map((b) => {
        const total = paymentsRows.reduce((sum, p) => {
          if (!p.paymentDate) return sum;
          const d = new Date(p.paymentDate);
          if (d >= b.start && d < b.end) return sum + Number(p.amount || 0);
          return sum;
        }, 0);
        return Math.round(total);
      });

      const pipeline = buckets.map((b) => {
        // Deals whose offer/created date falls in this month and that
        // were not yet closed/cancelled. Use acceptedAmount when
        // present, else offerAmount.
        const total = dealsRows.reduce((sum, d) => {
          const ref = d.offerDate ? new Date(d.offerDate) : d.createdAt ? new Date(d.createdAt) : null;
          if (!ref) return sum;
          if (ref < b.start || ref >= b.end) return sum;
          if (d.status === "cancelled") return sum;
          const amt = Number(d.acceptedAmount || d.offerAmount || 0);
          return sum + amt;
        }, 0);
        return Math.round(total);
      });

      res.json({
        months: buckets.map((b) => b.month),
        revenue,
        pipeline,
      });
    } catch (err) {
      logger.error("Dashboard sparklines error", err instanceof Error ? err : undefined);
      Errors.internal(res, err);
    }
  });
  
  // ============================================
  // TELEMETRY
  // ============================================
  
  // Unit 121: this endpoint stored nothing and, in production, logged nothing
  // either — it answered `{ success: true }` to every batch. Its only caller
  // (client/src/lib/telemetry.ts) now routes to the live PostHog sink instead,
  // so nothing should reach here at all.
  //
  // It is kept as an HONEST 410 rather than deleted: an old bundle cached in a
  // browser will keep POSTing for a while, and a 404 would read as a routing
  // bug to whoever sees it in the logs. Refuse-not-fabricate — a receipt for
  // work not done is the defect; a clear refusal is not.
  api.post("/api/telemetry", isAuthenticated, async (_req, res) => {
    logger.info("[telemetry] retired endpoint called — client should use the analytics sink");
    return Errors.gone(
      res,
      "Client telemetry is captured directly by the analytics sink; this endpoint stored nothing and no longer accepts events.",
    );
  });
  
  // ============================================
  // PORTFOLIO HEALTH ALERTS
  // ============================================

  api.get("/api/alerts/active", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      // Refresh alerts on each fetch (lightweight scan)
      await runPortfolioHealthJob(org.id);
      const alerts = await getActiveAlerts(org.id, await leadViewerForRequest(req));
      res.json(alerts);
    } catch (err) {
      Errors.internal(res, err);
    }
  });

  api.delete("/api/alerts/:id/dismiss", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const alertId = parseInt(routeParam(req.params.id));
      if (await alertIsHidden(org.id, await leadViewerForRequest(req), alertId)) return Errors.notFound(res, "Alert");
      if (!(await dismissAlert(org.id, alertId))) return Errors.notFound(res, "Alert");
      res.json({ success: true });
    } catch (err) {
      Errors.internal(res, err);
    }
  });

  // ============================================
  // GOALS
  // ============================================

  // GET /api/goals — list goals with computed current_value
  api.get("/api/goals", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const now = clock.now();

      const orgGoals = await db
        .select()
        .from(goals)
        .where(eq(goals.organizationId, org.id));

      // Compute current values dynamically per goal type
      const [
        dealsClosedRow,
        notesDeployedRow,
        revenueEarnedRow,
        leadsContactedRow,
      ] = await Promise.all([
        db.select({ count: sqlCount() }).from(deals)
          .where(and(eq(deals.organizationId, org.id), eq(deals.status, "closed"))),
        db.select({ count: sqlCount() }).from(notes)
          .where(and(eq(notes.organizationId, org.id), openNote(), liveNote())),
        db.select({ total: sql<number>`coalesce(sum(amount::numeric), 0)` }).from(payments)
          .where(and(eq(payments.organizationId, org.id), countedPayment())),
        db.select({ count: sqlCount() }).from(activityLog)
          .where(and(eq(activityLog.organizationId, org.id), eq(activityLog.action, "contact_logged"))),
      ]);

      const currentValues: Record<string, number> = {
        deals_closed: Number(dealsClosedRow[0]?.count ?? 0),
        notes_deployed: Number(notesDeployedRow[0]?.count ?? 0),
        revenue_earned: Number(revenueEarnedRow[0]?.total ?? 0),
        leads_contacted: Number(leadsContactedRow[0]?.count ?? 0),
      };

      const result = orgGoals.map(g => ({
        ...g,
        currentValue: currentValues[g.goalType] ?? 0,
        progressPct: Math.min(100, Math.round(
          (currentValues[g.goalType] ?? 0) / Number(g.targetValue) * 100
        )),
        isActive: new Date(g.periodStart) <= now && now <= new Date(g.periodEnd),
      }));

      res.json(result);
    } catch (err) {
      // The old comment said the quiet part out loud — *"Return empty goals
      // array so the page still renders"* — and that is the trade: the page
      // renders, and it tells a customer with four active goals that they have
      // none. A rendered lie is worse than an error state the client already
      // knows how to draw.
      Errors.internal(res, err);
    }
  });

  // POST /api/goals — create a goal
  api.post("/api/goals", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const parsed = insertGoalSchema.safeParse({ ...req.body, organizationId: org.id });
      if (!parsed.success) return Errors.validationFailed(res, parsed.error.flatten());

      const [goal] = await db.insert(goals).values(parsed.data).returning();
      res.status(201).json(goal);
    } catch (err) {
      Errors.internal(res, err);
    }
  });

  // DELETE /api/goals/:id — remove a goal
  api.delete("/api/goals/:id", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const id = parseInt(routeParam(req.params.id));
      await db.delete(goals).where(and(eq(goals.id, id), eq(goals.organizationId, org.id)));
      res.json({ success: true });
    } catch (err) {
      Errors.internal(res, err);
    }
  });

  // ============================================
  // EPIC J: "3 Things Today" AI-prioritized actions
  // GET /api/dashboard/today-priorities
  // ============================================

  api.get("/api/dashboard/today-priorities", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const orgId = org.id;
      const now = clock.now();
      const thirtyDaysAgo = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);
      const fortyFiveDaysAgo = new Date(now.getTime() - 45 * 24 * 60 * 60 * 1000);

      // Gather pipeline state in parallel
      const [unscoredLeads, staleFollowUps, campaignFreshness, pipelineState] = await Promise.allSettled([
        // Unscored leads (leads with no score or score null)
        db.select({ count: sql<number>`COUNT(*)` })
          .from(leads)
          .where(and(
            eq(leads.organizationId, orgId),
            // Same inert `converted` term as routes-today, same bare-SQL
            // spelling that hid it from the vocabulary scan.
            notInArray(leads.status, [...TERMINAL_LEAD_STATUSES]),
            sql`(score IS NULL OR last_score_at IS NULL)`,
            isNull(leads.deletedAt),
          )),

        // Stale follow-ups: leads not contacted in 28+ days
        db.select({ count: sql<number>`COUNT(*)` })
          .from(leads)
          .where(and(
            eq(leads.organizationId, orgId),
            // Same inert `converted` term as routes-today, same bare-SQL
            // spelling that hid it from the vocabulary scan.
            notInArray(leads.status, [...TERMINAL_LEAD_STATUSES]),
            sql`(last_contacted_at IS NULL OR last_contacted_at < ${new Date(now.getTime() - 28 * 24 * 60 * 60 * 1000).toISOString()})`,
            isNull(leads.deletedAt),
          )),

        // Campaign freshness: when was the last campaign sent?
        db.select({
          lastSent: sql<string>`MAX(created_at)`,
          count: sql<number>`COUNT(*)`,
        })
          .from(sql`campaigns`)
          .where(sql`organization_id = ${orgId}`),

        // Pipeline deals by status
        db.select({
          status: deals.status,
          count: sql<number>`COUNT(*)`,
        })
          .from(deals)
          .where(eq(deals.organizationId, orgId))
          .groupBy(deals.status),
      ]);

      const unscoredCount = unscoredLeads.status === "fulfilled"
        ? Number(unscoredLeads.value[0]?.count) || 0 : 0;
      const staleCount = staleFollowUps.status === "fulfilled"
        ? Number(staleFollowUps.value[0]?.count) || 0 : 0;
      const campaignData = campaignFreshness.status === "fulfilled" ? campaignFreshness.value[0] : null;
      const lastCampaignDaysAgo = campaignData?.lastSent
        ? Math.floor((now.getTime() - new Date(campaignData.lastSent).getTime()) / 86400000)
        : null; // never mailed, or the read failed: no history to state

      // One rule, shared with Today's queue. It never pads: an org with
      // nothing to act on gets an empty list (see paxPriorities.ts).
      const priorities = buildPaxPriorities({
        unscoredCount,
        staleCount,
        lastCampaignDaysAgo,
        runsLandMail: (org as { investorType?: string | null }).investorType !== "notes",
      });

      res.json({
        priorities,
        generatedAt: clock.now().toISOString(),
        meta: {
          unscoredLeads: unscoredCount,
          staleFollowUps: staleCount,
          lastCampaignDaysAgo: lastCampaignDaysAgo === null ? null : Math.min(lastCampaignDaysAgo, 999),
        },
      });
    } catch (err) {
      logger.error("Today priorities error", err instanceof Error ? err : undefined);
      Errors.internal(res, err);
    }
  });

}
