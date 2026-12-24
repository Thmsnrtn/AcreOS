import type { Express } from "express";
import { storage } from "./storage";
import { z } from "zod";
import { isAuthenticated } from "./auth";
import { getOrCreateOrg } from "./middleware/getOrCreateOrg";
import { deals, leads } from "@shared/schema";
import { db } from "./db";
import { eq, and, gte, count, sql, isNull } from "drizzle-orm";
import { getOrganizationId, getUserId, type AuthenticatedRequest } from "./types/request";
import { getOrganization } from "./types/request";
import { Errors } from "./utils/errors";
import { omitServerOwnedFields } from "./utils/updatePayload";
import { logger } from "./utils/logger";
import { addMonths } from "./utils/dateUtils";
import { clock } from "./utils/clock";
import { routeParam } from "./utils/routeParams";
import { leadViewerForRequest } from "./utils/assignedLeadScope";
import { tasksVisibleTo } from "./services/recordsForViewer";
import { taskFor } from "./routes-crm-extras";

export function registerAnalyticsRoutes(app: Express): void {
  const api = app;

  // ANALYTICS & REPORTING (Phase 7)
  // ============================================

  function parseDateRange(range: string): { startDate: Date; endDate: Date } {
    const endDate = clock.now();
    let startDate = clock.now();
    
    switch (range) {
      case '7d':
        startDate.setDate(endDate.getDate() - 7);
        break;
      case '30d':
        startDate.setDate(endDate.getDate() - 30);
        break;
      case '90d':
        startDate.setDate(endDate.getDate() - 90);
        break;
      case '1y':
        startDate.setFullYear(endDate.getFullYear() - 1);
        break;
      default:
        startDate.setDate(endDate.getDate() - 30);
    }
    
    return { startDate, endDate };
  }

  // GET /api/analytics/executive - Executive metrics
  api.get("/api/analytics/executive", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const range = (req.query.range as string) || '30d';
      const dateRange = parseDateRange(range);
      
      const metrics = await storage.getExecutiveMetrics(org.id, dateRange);
      res.json(metrics);
    } catch (error) {
      logger.error("Get executive metrics error", error);
      Errors.internal(res, error);
    }
  });

  // GET /api/analytics/revenue - Revenue metrics
  api.get("/api/analytics/revenue", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const range = (req.query.range as string) || '30d';
      const dateRange = parseDateRange(range);
      
      const metrics = await storage.getRevenueMetrics(org.id, dateRange);
      res.json(metrics);
    } catch (error) {
      logger.error("Get revenue metrics error", error);
      Errors.internal(res, error);
    }
  });

  // GET /api/analytics/leads - Lead metrics
  api.get("/api/analytics/leads", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const range = (req.query.range as string) || '30d';
      const dateRange = parseDateRange(range);
      
      const metrics = await storage.getLeadMetrics(org.id, dateRange);
      res.json(metrics);
    } catch (error) {
      logger.error("Get lead metrics error", error);
      Errors.internal(res, error);
    }
  });

  // GET /api/analytics/deals - Deal metrics
  api.get("/api/analytics/deals", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const range = (req.query.range as string) || '30d';
      const dateRange = parseDateRange(range);
      
      const metrics = await storage.getDealMetrics(org.id, dateRange);
      res.json(metrics);
    } catch (error) {
      logger.error("Get deal metrics error", error);
      Errors.internal(res, error);
    }
  });

  // GET /api/analytics/campaigns - Campaign metrics
  api.get("/api/analytics/campaigns", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const range = (req.query.range as string) || '30d';
      const dateRange = parseDateRange(range);
      
      const metrics = await storage.getCampaignMetrics(org.id, dateRange);
      res.json(metrics);
    } catch (error) {
      logger.error("Get campaign metrics error", error);
      Errors.internal(res, error);
    }
  });

  // GET /api/analytics/pipeline - Pipeline value by stage
  api.get("/api/analytics/pipeline", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      
      const metrics = await storage.getPipelineValue(org.id);
      res.json(metrics);
    } catch (error) {
      logger.error("Get pipeline metrics error", error);
      Errors.internal(res, error);
    }
  });

  // GET /api/analytics/velocity - Deal velocity metrics
  api.get("/api/analytics/velocity", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const range = (req.query.range as string) || '30d';
      const dateRange = parseDateRange(range);
      
      const metrics = await storage.getDealVelocity(org.id, dateRange);
      res.json(metrics);
    } catch (error) {
      logger.error("Get velocity metrics error", error);
      Errors.internal(res, error);
    }
  });

  // GET /api/analytics/conversions - Conversion rates
  api.get("/api/analytics/conversions", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const range = (req.query.range as string) || '30d';
      const dateRange = parseDateRange(range);
      
      const metrics = await storage.getConversionRates(org.id, dateRange);
      res.json(metrics);
    } catch (error) {
      logger.error("Get conversion metrics error", error);
      Errors.internal(res, error);
    }
  });

  // ============================================
  // AUTOMATION RULES — REMOVED (Wave A "Nothing lies", 2026-07-29).
  // The /api/automation-rules CRUD + /api/automation-executions endpoints
  // backed a dead parallel automation surface: rules could be authored but
  // no execution engine ever ran them (createAutomationExecution had zero
  // call sites). The real, engine-backed surface is /api/workflows
  // (server/services/workflow-engine.ts). See docs/company/deletion-ledger.md.
  // ============================================

  // ============================================
  // WORKSPACE PRESETS - Power User Features
  // ============================================

  api.get("/api/workspaces", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const user = req.user;
      const userId = user?.id || user?.id;
      const presets = await storage.getWorkspacePresets(org.id, userId);
      res.json(presets);
    } catch (error) {
      logger.error("Get workspace presets error", error);
      Errors.internal(res, error);
    }
  });

  api.post("/api/workspaces", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const user = req.user;
      const userId = user?.id || user?.id;
      
      const preset = await storage.createWorkspacePreset({
        ...omitServerOwnedFields(req.body),
        organizationId: org.id,
        userId,
      });
      res.status(201).json(preset);
    } catch (error) {
      logger.error("Create workspace preset error", error);
      Errors.internal(res, error);
    }
  });

  api.delete("/api/workspaces/:id", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const id = parseInt(routeParam(req.params.id));
      
      const existing = await storage.getWorkspacePreset(org.id, id);
      if (!existing) {
        return Errors.notFound(res, "Workspace preset");
      }
      
      await storage.deleteWorkspacePreset(id, org.id);
      res.json({ success: true });
    } catch (error) {
      logger.error("Delete workspace preset error", error);
      Errors.internal(res, error);
    }
  });

  // ============================================
  // ENHANCED TASKS (Phase 8.2)
  // ============================================

  // GET /api/tasks/my - Get current user's tasks
  api.get("/api/tasks/my", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const user = req.user;
      const userId = user?.id || user.id;
      
      const tasks = await storage.getMyTasks(org.id, userId);
      res.json(tasks);
    } catch (error) {
      logger.error("Get my tasks error", error);
      Errors.internal(res, error);
    }
  });

  // GET /api/tasks/entity/:entityType/:entityId - Get tasks for entity
  api.get("/api/tasks/entity/:entityType/:entityId", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const entityType = routeParam(req.params.entityType);
      const entityId = routeParam(req.params.entityId);
      
      const tasks = await storage.getTasksByEntity(org.id, entityType, parseInt(entityId));
      res.json(await tasksVisibleTo(org.id, await leadViewerForRequest(req), tasks));
    } catch (error) {
      logger.error("Get entity tasks error", error);
      Errors.internal(res, error);
    }
  });

  // PUT /api/tasks/:id/complete - Mark task as complete
  api.put("/api/tasks/:id/complete", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const id = parseInt(routeParam(req.params.id));
      
      const existing = await taskFor(req, id);
      if (!existing) {
        return Errors.notFound(res, "Task");
      }
      
      const completed = await storage.completeTask(id, org.id);
      res.json(completed);
    } catch (error) {
      logger.error("Complete task error", error);
      Errors.internal(res, error);
    }
  });

  // ============================================
  // NOTIFICATIONS (Phase 8.3)
  // ============================================

  // GET /api/notifications - Get user's notifications
  api.get("/api/notifications", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const user = req.user;
      const userId = user?.id || user.id;
      const unreadOnly = req.query.unreadOnly === 'true';
      
      const notifications = await storage.getNotifications(org.id, userId, unreadOnly);
      res.json(notifications);
    } catch (error) {
      logger.error("Get notifications error", error);
      Errors.internal(res, error);
    }
  });

  // GET /api/notifications/count - Get unread notification count
  api.get("/api/notifications/count", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const user = req.user;
      const userId = user?.id || user.id;
      
      const count = await storage.getUnreadNotificationCount(org.id, userId);
      res.json({ count });
    } catch (error) {
      logger.error("Get notification count error", error);
      Errors.internal(res, error);
    }
  });

  // PUT /api/notifications/:id/read - Mark notification as read
  api.put("/api/notifications/:id/read", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const id = parseInt(routeParam(req.params.id));
      // Tenant- and user-scoped. The repo grew both predicates in audit F-23-4
      // and F-17-1, but this call site never passed them — the fix was built and
      // left unwired (2026-09-04). routes-sovereign-integration.ts:158 shows the
      // adopted form.
      const notification = await storage.markNotificationRead(
        id,
        getOrganizationId(req as AuthenticatedRequest),
        getUserId(req as AuthenticatedRequest),
      );
      res.json(notification);
    } catch (error) {
      logger.error("Mark notification read error", error);
      Errors.internal(res, error);
    }
  });

  // PUT /api/notifications/read-all - Mark all notifications as read
  api.put("/api/notifications/read-all", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const user = req.user;
      const userId = user?.id || user.id;
      
      await storage.markAllNotificationsRead(org.id, userId);
      res.json({ success: true });
    } catch (error) {
      logger.error("Mark all notifications read error", error);
      Errors.internal(res, error);
    }
  });

  // ============================================

  // GET /api/analytics/team-leaderboard and GET /api/analytics/team-kpi were
  // deleted 2026-11-06 (W2-TEAM): no client caller (their pages were archived
  // 2026-06-01), an invented ranking score, a hardcoded "—" KPI, revenue read
  // from columns deals does not have, and lead counts that compared a team-
  // member id to a user id. The live team dashboard is GET /api/team/performance
  // (Analytics → Team). Do not re-add them.

  // GET /api/analytics/cohorts lives in server/routes-cohort-analysis.ts:24
  // (mounted at routes.ts:2262) — the single code path. The duplicate here was
  // dead AND worse: it cast `segmentBy` to any and passed an Invalid Date
  // straight into the service, where the live one whitelists six segment values
  // and rejects unparseable dates. Do not re-add it.

  // ============================================
  // COHORT RETENTION DASHBOARD
  // Groups organizations/leads by signup week/month,
  // computes retention curves, revenue per cohort,
  // and lead conversion rates.
  // ============================================

  api.get("/api/analytics/cohort-dashboard", isAuthenticated, getOrCreateOrg, async (req: any, res) => {
    try {
      const org = getOrganization(req as AuthenticatedRequest);
      const granularity = (req.query.granularity as string) || "week";
      const weeksBack = parseInt(req.query.weeksBack as string) || 12;

      const now = clock.now();
      const cutoff = new Date(now);
      if (granularity === "month") {
        const adjusted = addMonths(cutoff, -weeksBack);
        cutoff.setTime(adjusted.getTime());
      } else {
        cutoff.setDate(cutoff.getDate() - weeksBack * 7);
      }

      // Truncation expression based on granularity
      const truncExpr = granularity === "month"
        ? sql`date_trunc('month', ${leads.createdAt})`
        : sql`date_trunc('week', ${leads.createdAt})`;

      // 1. Signup cohorts: leads grouped by created_at period
      const cohortSignups = await db
        .select({
          cohort: truncExpr.as("cohort"),
          total: count().as("total"),
        })
        .from(leads)
        .where(
          and(
            eq(leads.organizationId, org.id),
            gte(leads.createdAt, cutoff),
            isNull(leads.deletedAt),
          )
        )
        .groupBy(sql`cohort`)
        .orderBy(sql`cohort`);

      // 2. Retention: leads that are still "active" (status != new and updated within each week bucket)
      // We measure retention by checking if leads were updated after their cohort start
      const retentionData = await db
        .select({
          cohort: truncExpr.as("cohort"),
          weeksAfter: sql<number>`
            FLOOR(EXTRACT(EPOCH FROM (${leads.updatedAt} - ${truncExpr})) / (7 * 86400))
          `.as("weeks_after"),
          activeCount: count().as("active_count"),
        })
        .from(leads)
        .where(
          and(
            eq(leads.organizationId, org.id),
            gte(leads.createdAt, cutoff),
            sql`${leads.updatedAt} > ${leads.createdAt}`,
            isNull(leads.deletedAt),
          )
        )
        .groupBy(sql`cohort`, sql`weeks_after`)
        .orderBy(sql`cohort`, sql`weeks_after`);

      // 3. Revenue per cohort: sum deals closed value grouped by the lead cohort period
      // Since deals don't directly link to leads, we use deal creation date mapped to the same cohort periods
      const dealTruncExpr = granularity === "month"
        ? sql`date_trunc('month', ${deals.createdAt})`
        : sql`date_trunc('week', ${deals.createdAt})`;

      const revenueByCohort = await db
        .select({
          cohort: dealTruncExpr.as("cohort"),
          totalRevenue: sql<string>`COALESCE(SUM(CAST(${deals.acceptedAmount} AS numeric)), 0)`.as("total_revenue"),
          closedDeals: count().as("closed_deals"),
        })
        .from(deals)
        .where(
          and(
            eq(deals.organizationId, org.id),
            eq(deals.status, "closed"),
            gte(deals.createdAt, cutoff)
          )
        )
        .groupBy(sql`cohort`)
        .orderBy(sql`cohort`);

      // 4. Lead conversion rates by cohort
      const conversionByCohort = await db
        .select({
          cohort: truncExpr.as("cohort"),
          totalLeads: count().as("total_leads"),
          contacted: sql<number>`COUNT(CASE WHEN ${leads.status} != 'new' THEN 1 END)`.as("contacted"),
          converted: sql<number>`COUNT(CASE WHEN ${leads.status} = 'closed' THEN 1 END)`.as("converted"),
        })
        .from(leads)
        .where(
          and(
            eq(leads.organizationId, org.id),
            gte(leads.createdAt, cutoff),
            isNull(leads.deletedAt),
          )
        )
        .groupBy(sql`cohort`)
        .orderBy(sql`cohort`);

      // Build cohort labels and combine data
      const cohortMap = new Map<string, any>();

      for (const row of cohortSignups) {
        const label = new Date(row.cohort as string).toLocaleDateString("en-US", {
          month: "short",
          day: granularity === "week" ? "numeric" : undefined,
          year: "numeric",
        });
        cohortMap.set(String(row.cohort), {
          label,
          cohortDate: row.cohort,
          signups: Number(row.total),
          retention: [] as { week: number; active: number; rate: number }[],
          revenue: 0,
          closedDeals: 0,
          totalLeads: 0,
          contacted: 0,
          converted: 0,
          contactRate: 0,
          conversionRate: 0,
        });
      }

      // Merge retention data
      for (const row of retentionData) {
        const cohort = cohortMap.get(String(row.cohort));
        if (cohort) {
          const weekBucket = Math.floor(Number(row.weeksAfter));
          if (weekBucket >= 0 && weekBucket <= weeksBack) {
            cohort.retention.push({
              week: weekBucket,
              active: Number(row.activeCount),
              rate: cohort.signups > 0 ? Number(row.activeCount) / cohort.signups : 0,
            });
          }
        }
      }

      // Merge revenue data
      for (const row of revenueByCohort) {
        const cohort = cohortMap.get(String(row.cohort));
        if (cohort) {
          cohort.revenue = Number(row.totalRevenue);
          cohort.closedDeals = Number(row.closedDeals);
        }
      }

      // Merge conversion data
      for (const row of conversionByCohort) {
        const cohort = cohortMap.get(String(row.cohort));
        if (cohort) {
          cohort.totalLeads = Number(row.totalLeads);
          cohort.contacted = Number(row.contacted);
          cohort.converted = Number(row.converted);
          cohort.contactRate = cohort.totalLeads > 0 ? cohort.contacted / cohort.totalLeads : 0;
          cohort.conversionRate = cohort.totalLeads > 0 ? cohort.converted / cohort.totalLeads : 0;
        }
      }

      const cohorts = Array.from(cohortMap.values());

      res.json({
        granularity,
        weeksBack,
        cohorts,
        generatedAt: clock.now().toISOString(),
      });
    } catch (error) {
      logger.error("Cohort dashboard error", error instanceof Error ? error : undefined);
      Errors.internal(res, error);
    }
  });

  // ============================================
  // T92 — ATTRIBUTION ANALYTICS
  // Which campaigns, channels, and touch numbers convert leads?
  // Provides ROI scoring per campaign and channel.
  // ============================================

  api.get("/api/analytics/attribution", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const from = req.query.from ? new Date(req.query.from as string) : new Date(clock.nowMs() - 90 * 86400000);
      const to = req.query.to ? new Date(req.query.to as string) : clock.now();
      const { getAttributionReport } = await import("./services/attributionService");
      const report = await getAttributionReport(org.id, from, to);
      res.json(report);
    } catch (err) {
      Errors.internal(res, err);
    }
  });

  // ============================================
  // T93 — OFFER BATCH ROUTES
  // Create and manage automated offer batches.
  // ============================================

  api.post("/api/offers/batch", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const user = req.user;
      const { createOfferBatch, OfferBatchUnavailableError } = await import("./services/offerBatchService");
      const { parcels = [], ...configBody } = req.body ?? {};
      const userIdNum = parseInt(String(user.id), 10);
      try {
        const batch = await createOfferBatch(parcels, {
          ...configBody,
          orgId: org.id,
          userId: Number.isNaN(userIdNum) ? 0 : userIdNum,
        });
        res.json(batch);
      } catch (refusal) {
        // Nothing processes a batch yet, so none is created (offerBatchService).
        if (refusal instanceof OfferBatchUnavailableError) {
          return Errors.badRequest(res, refusal.message, { reason: refusal.reason });
        }
        throw refusal;
      }
    } catch (err: any) {
      // The refusal above is the only client-facing answer; anything else is
      // a fault, never the error's own text as a 400.
      Errors.internal(res, err);
    }
  });

  api.get("/api/offers/batch/:id/status", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const { getBatchStatus } = await import("./services/offerBatchService");
      const batch = await getBatchStatus(parseInt(routeParam(req.params.id), 10), org.id);
      if (!batch) return Errors.notFound(res, "Batch");
      res.json(batch);
    } catch (err) {
      Errors.internal(res, err);
    }
  });

}
