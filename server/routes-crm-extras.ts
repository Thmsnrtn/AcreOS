import type { Express, Response } from "express";
import { omitProtectedFields } from "./utils/updatePayload";
import { getOrganization, type AuthenticatedRequest } from "./types/request";
import { storage, db } from "./storage";
import { z } from "zod";
import { insertTaskSchema, activityEvents } from "@shared/schema";
import { eq, and, desc, inArray, sql } from "drizzle-orm";
import { isAuthenticated } from "./auth";
import { getOrCreateOrg } from "./middleware/getOrCreateOrg";
import { usageMeteringService, creditService } from "./services/credits";
import { activityLogger } from "./services/activityLogger";
import { activityVisibleTo } from "./services/activityForViewer";
import { visiblePage } from "./services/noticeLeadScope";
import { leadViewerForRequest } from "./utils/assignedLeadScope";
import { generateOfferSuggestions, generateOfferLetter, predictAcceptanceProbability, type PropertyData, type OfferLetterRequest, type AcceptancePredictionRequest } from "./services/aiOfferService";
import { logger } from "./utils/logger";
import { assertFeeSimpleOrThrow, handleLandStatusError } from "./utils/landStatus";
import { Errors } from "./utils/errors";
import { clock } from "./utils/clock";
import { calendarDayIn } from "@shared/dates/calendar";
import { routeParam } from "./utils/routeParams";
import { isAssignableLeadMember, NOT_ON_THE_TEAM } from "./utils/orgScope";
import { mayOpenRecord, tasksVisibleTo } from "./services/recordsForViewer";
import { withDeletedRecords } from "./services/deletedTaskRecords";
import { finishedARepeat } from "./utils/taskRecurrence";
import { TASK_STATUSES } from "@shared/forms/entity-forms";

/** This organization's task, unless it is, to this person, not there. */
export async function taskFor(req: AuthenticatedRequest, id: number) {
  const orgId = getOrganization(req).id;
  const task = await storage.getTask(orgId, id);
  return task && (await tasksVisibleTo(orgId, await leadViewerForRequest(req), [task])).length > 0 ? task : undefined;
}

export function registerCRMExtrasRoutes(app: Express): void {
  const api = app;

  // AI OFFER GENERATION
  // ============================================
  
  api.post("/api/ai/generate-offer", isAuthenticated, getOrCreateOrg, async (req: AuthenticatedRequest, res: Response) => {
    try {
      const propertyData: PropertyData = req.body;

      if (!propertyData.county || !propertyData.state || !propertyData.sizeAcres) {
        return Errors.badRequest(res, "Missing required fields: county, state, and sizeAcres are required");
      }

      // Aniyah §2 — block AI offer generation on Indian-Country parcels.
      const org = getOrganization(req);
      if (propertyData.id && org?.id) {
        const parcel = await storage.getProperty(org.id, Number(propertyData.id));
        assertFeeSimpleOrThrow(parcel ?? null, "blind-offer");
      }

      const result = await generateOfferSuggestions(propertyData, { organizationId: org?.id });

      if (!result.success) {
        return Errors.badRequest(res, String(result.error ?? "Bad request"));
      }

      res.json(result);
    } catch (error) {
      if (handleLandStatusError(res, error)) return;
      logger.error("AI generate-offer error", error);
      Errors.internal(res, error);
    }
  });

  api.post("/api/ai/generate-letter", isAuthenticated, getOrCreateOrg, async (req: AuthenticatedRequest, res: Response) => {
    try {
      const request: OfferLetterRequest = req.body;

      if (!request.property || !request.offerAmount || !request.buyerName || !request.tone) {
        return Errors.badRequest(res, "Missing required fields: property, offerAmount, buyerName, and tone are required");
      }

      if (!["professional", "friendly", "urgent"].includes(request.tone)) {
        return Errors.badRequest(res, "Tone must be one of: professional, friendly, urgent");
      }

      // Aniyah §2 — block AI offer letter generation on Indian-Country parcels.
      const org = getOrganization(req);
      if (request.property?.id && org?.id) {
        const parcel = await storage.getProperty(org.id, Number(request.property.id));
        assertFeeSimpleOrThrow(parcel ?? null, "offer-letter");
      }

      const { property, offerAmount, buyerName, buyerCompany, buyerPhone, buyerEmail, tone, terms, sellerName } = request;
      // The company is the signed-in one, never one the request names.
      const result = await generateOfferLetter({
        organizationId: org.id, property, offerAmount, buyerName, buyerCompany, buyerPhone, buyerEmail, tone, terms, sellerName,
      });

      if (!result.success) {
        return Errors.badRequest(res, String(result.error ?? "Bad request"));
      }

      res.json(result);
    } catch (error) {
      if (handleLandStatusError(res, error)) return;
      logger.error("AI generate-letter error", error);
      Errors.internal(res, error);
    }
  });
  
  api.post("/api/ai/predict-acceptance", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const request: AcceptancePredictionRequest = req.body;
      
      if (!request.property || !request.offerAmount || !request.estimatedMarketValue) {
        return Errors.badRequest(res, "Missing required fields: property, offerAmount, and estimatedMarketValue are required");
      }
      
      const result = await predictAcceptanceProbability(request);
      
      if (!result.success) {
        return Errors.badRequest(res, String(result.error ?? "Bad request"));
      }
      
      res.json(result);
    } catch (error) {
      logger.error("AI predict-acceptance error", error);
      Errors.internal(res, error);
    }
  });

  // ============================================
  // ACTIVITY FEED (15.1)
  // ============================================
  
  api.get("/api/activity", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      // Bounded both ways: a negative LIMIT/OFFSET is a Postgres error, and a
      // repeated ?eventTypes= arrives as an array.
      const limit = Math.max(1, Math.min(parseInt(String(req.query.limit)) || 50, 100));
      const offset = Math.max(0, parseInt(String(req.query.offset)) || 0);
      const eventTypes = ([] as unknown[])
        .concat(req.query.eventTypes ?? [])
        .flatMap((t) => (typeof t === "string" ? t.split(",") : []))
        .map((t) => t.trim())
        .filter(Boolean);
      const entityType = typeof req.query.entityType === "string" ? req.query.entityType : undefined;
      
      const orgId = req.organization!.id;

      // Filtered and paged IN SQL (DEFECT-0162). This read limit+offset rows
      // of ANY type and filtered afterwards, so the Payments / Communications
      // tabs searched only the latest 50 events and said "No activity recorded
      // yet" while hundreds existed — and `hasMore` compared the fetched rows
      // with offset+limit, so it could never be true and "Load more" never
      // appeared.
      const filters = and(
        eventTypes && eventTypes.length > 0 ? inArray(activityEvents.eventType, eventTypes) : undefined,
        entityType ? eq(activityEvents.entityType, entityType) : undefined,
      );
      const read = (take: number, skip: number) =>
        db.select().from(activityEvents)
          .where(and(eq(activityEvents.organizationId, orgId), filters))
          .orderBy(desc(activityEvents.eventDate))
          .limit(take)
          .offset(skip);

      // A member limited to their assigned leads gets pages of what they may
      // see. How many there are in all counts everyone's leads, so not theirs.
      const viewer = await leadViewerForRequest(req);
      if (viewer.scope) {
        const mine = await visiblePage(viewer, { limit: limit + 1, offset }, read, (rows) => activityVisibleTo(orgId, viewer, rows));
        return res.json({ events: mine.slice(0, limit), hasMore: mine.length > limit, total: null });
      }

      const [page, [{ total }]] = await Promise.all([
        read(limit + 1, offset),
        db.select({ total: sql<number>`count(*)::int` }).from(activityEvents)
          .where(and(eq(activityEvents.organizationId, orgId), filters)),
      ]);

      res.json({
        events: page.slice(0, limit),
        hasMore: page.length > limit,
        total: Number(total),
      });
    } catch (error) {
      logger.error("Activity feed error", error);
      Errors.internal(res, error);
    }
  });

  // ============================================
  // NOTIFICATION PREFERENCES (15.2) — REMOVED (P10-2 Gate 1, 2026-11-30)
  // The legacy table-backed GET/POST/PUT /api/notification-preferences
  // surface was removed: no client ever called it, and every send-side
  // consumer reads the per-user JSON matrix via
  // server/services/notificationPreferences.ts (the live surface is
  // /api/notifications/preferences). The notification_preferences TABLE
  // itself is untouched — its retirement is a separate, unapproved gate.
  // ============================================

  // ============================================
  // TASK MANAGEMENT (17.1, 17.2, 17.3)
  // ============================================

  api.get("/api/tasks", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const orgId = req.organization!.id;
      const filters: NonNullable<Parameters<typeof storage.getTasks>[1]> = {};
      
      if (req.query.status) filters.status = req.query.status as string;
      if (req.query.priority) filters.priority = req.query.priority as string;
      if (req.query.assignedTo) filters.assignedTo = parseInt(req.query.assignedTo as string);
      if (req.query.entityType) filters.entityType = req.query.entityType as string;
      if (req.query.entityId) filters.entityId = parseInt(req.query.entityId as string);

      // The Tasks page's Overdue / Today / This week tabs. Same day and same
      // "open" rule as dashboard-summary below, so the two always agree.
      const { overdue, due_date: due } = req.query;
      if (due !== undefined && due !== "today" && due !== "week") {
        return Errors.badRequest(res, "due_date must be today or week");
      }
      if (overdue === "true" || due) {
        const DAY_MS = 24 * 60 * 60 * 1000;
        const today = calendarDayIn(clock.now(), req.organization!.timezone);
        if (overdue === "true") {
          filters.openOnly = true;
          filters.dueBefore = today;
        } else {
          // Done tasks are left out unless a status was asked for.
          filters.openOnly = !filters.status;
          filters.dueFrom = today;
          // "This week" is today and the six days after it.
          filters.dueBefore = new Date(today.getTime() + (due === "week" ? 7 : 1) * DAY_MS);
        }
      }
      
      const tasks = await storage.getTasks(orgId, Object.keys(filters).length > 0 ? filters : undefined);
      res.json(await withDeletedRecords(orgId, await tasksVisibleTo(orgId, await leadViewerForRequest(req), tasks)));
    } catch (error) {
      logger.error("Get tasks error", error);
      Errors.internal(res, error);
    }
  });

  // dashboard-summary — MUST stay above /api/tasks/:id in THIS file. The
  // 2026-07-11 sweep put it above :id in routes.ts, which was inert:
  // registerCRMExtrasRoutes(app) runs ahead of every other /api/tasks
  // registration, so per-file order in routes.ts was not the real order.
  // Moved here 2026-08-27 when the whole inline /api/tasks surface in
  // routes.ts was retired as unreachable (lint:route-shadowing).
  api.get("/api/tasks/dashboard-summary", isAuthenticated, getOrCreateOrg, async (req: AuthenticatedRequest, res: Response) => {
    try {
      const orgId = req.organization!.id;
      
      // Get all pending/in_progress tasks
      const allTasks = await tasksVisibleTo(orgId, await leadViewerForRequest(req), await storage.getTasks(orgId));
      const activeTasks = allTasks.filter(t => t.status === "pending" || t.status === "in_progress");
      
      // Today where the customer is, not where the server is.
      const todayStart = calendarDayIn(clock.now(), req.organization!.timezone);
      const todayEnd = new Date(todayStart.getTime() + 24 * 60 * 60 * 1000);
      
      const overdue: typeof activeTasks = [];
      const dueToday: typeof activeTasks = [];
      
      for (const task of activeTasks) {
        if (!task.dueDate) continue;
        const due = new Date(task.dueDate);
        if (due < todayStart) {
          overdue.push(task);
        } else if (due >= todayStart && due < todayEnd) {
          dueToday.push(task);
        }
      }
      
      // Sort by priority (urgent > high > medium > low), then by dueDate
      const priorityOrder: Record<string, number> = { urgent: 0, high: 1, medium: 2, low: 3 };
      const sortFn = (a: typeof activeTasks[0], b: typeof activeTasks[0]) => {
        const pa = priorityOrder[a.priority] ?? 4;
        const pb = priorityOrder[b.priority] ?? 4;
        if (pa !== pb) return pa - pb;
        if (a.dueDate && b.dueDate) return new Date(a.dueDate).getTime() - new Date(b.dueDate).getTime();
        return 0;
      };
      
      overdue.sort(sortFn);
      dueToday.sort(sortFn);
      
      res.json({
        overdue: overdue.slice(0, 10),
        dueToday: dueToday.slice(0, 10),
        overdueCount: overdue.length,
        dueTodayCount: dueToday.length,
      });
    } catch (error) {
      logger.error("Get dashboard tasks summary error", error instanceof Error ? error : undefined);
      Errors.internal(res, error);
    }
  });

  api.get("/api/tasks/:id", isAuthenticated, getOrCreateOrg, async (req, res, next) => {
    try {
      const orgId = req.organization!.id;
      const id = parseInt(routeParam(req.params.id));
      // Not a numeric id — this route does not own the request. Hand it to the
      // next matching registration (GET /api/tasks/my in routes-analytics.ts)
      // rather than binding NaN into an integer column. Until 2026-08-27 this
      // guard did not exist, so the "My" tab in tasks.tsx had NEVER loaded:
      // /api/tasks/my matched here first and died as NaN.
      if (!Number.isInteger(id)) return next();
      
      const task = await taskFor(req, id);
      if (!task) {
        return Errors.notFound(res, "Task");
      }
      
      res.json(task);
    } catch (error) {
      logger.error("Get task error", error);
      Errors.internal(res, error);
    }
  });

  api.post("/api/tasks", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const orgId = req.organization!.id;
      const userId = req.user.id;
      
      const validated = insertTaskSchema.parse({
        ...req.body,
        organizationId: orgId,
        createdBy: userId,
        dueDate: req.body.dueDate ? new Date(req.body.dueDate) : null,
        nextOccurrence: req.body.nextOccurrence ? new Date(req.body.nextOccurrence) : null,
      });
      
      const { entityType, entityId } = validated;
      if (!(await mayOpenRecord(orgId, await leadViewerForRequest(req), { entityType, entityId }))) return Errors.notFound(res, "Record");
      
      if (!(await isAssignableLeadMember(validated.assignedTo, orgId))) return Errors.badRequest(res, NOT_ON_THE_TEAM);

      const task = await storage.createTask(validated);
      
      await activityLogger.logTaskCreated(
        orgId,
        task.id,
        task.title,
        task.entityType as any,
        task.entityId ?? undefined,
        userId
      );
      
      await storage.createAuditLogEntry({
        organizationId: orgId,
        userId,
        action: "create",
        entityType: "task",
        entityId: task.id,
        changes: { after: validated, fields: Object.keys(validated) },
        ipAddress: req.ip || req.socket?.remoteAddress,
        userAgent: req.headers["user-agent"],
      });
      
      res.status(201).json(task);
    } catch (error) {
      logger.error("Create task error", error);
      Errors.internal(res, error);
    }
  });

  api.put("/api/tasks/:id", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const orgId = req.organization!.id;
      const userId = req.user.id;
      const id = parseInt(routeParam(req.params.id));
      
      const existingTask = await taskFor(req, id);
      if (!existingTask) {
        return Errors.notFound(res, "Task");
      }
      
      // The body may not carry the task's identity or tenancy — `{
      // organizationId }` moved the task into another org — and the write
      // names the org (audit of 9ed61f4).
      const updates: any = omitProtectedFields(req.body);
      // An emptied date box sends "": the task then has no date.
      for (const field of ["dueDate", "nextOccurrence"]) {
        if (!(field in updates)) continue;
        updates[field] = updates[field] ? new Date(updates[field]) : null;
        if (updates[field] && Number.isNaN(updates[field].getTime())) return Errors.badRequest(res, "That date could not be read.");
      }
      delete updates.completedAt; // follows the status, never the request
      if (updates.status !== undefined && !(TASK_STATUSES as readonly unknown[]).includes(updates.status)) {
        return Errors.badRequest(res, "Choose a status for the task.");
      }
      
      // Linking it to another record is held to the same rule as opening that record.
      if (updates.entityType !== undefined || updates.entityId !== undefined) {
        const { entityType, entityId } = { ...existingTask, ...updates };
        if (!(await mayOpenRecord(orgId, await leadViewerForRequest(req), { entityType, entityId }))) return Errors.notFound(res, "Record");
      }
      
      // Only a new choice is checked: a task someone left behind can still be edited.
      if (updates.assignedTo !== undefined && updates.assignedTo !== existingTask.assignedTo && !(await isAssignableLeadMember(updates.assignedTo, orgId))) {
        return Errors.badRequest(res, NOT_ON_THE_TEAM);
      }

      const task = await storage.updateTask(id, updates, orgId);
      // Completed from the edit form is completed: a repeating task gets its next one.
      if (finishedARepeat(existingTask, task)) await storage.createNextRecurringTask(orgId, task);
      
      const changes = Object.keys(updates).filter(k => k !== 'updatedAt').join(', ');
      await activityLogger.logTaskUpdated(
        orgId,
        task.id,
        task.title,
        changes,
        task.entityType as any,
        task.entityId ?? undefined,
        userId
      );
      
      await storage.createAuditLogEntry({
        organizationId: orgId,
        userId,
        action: "update",
        entityType: "task",
        entityId: task.id,
        changes: { before: existingTask, after: task, fields: Object.keys(updates) },
        ipAddress: req.ip || req.socket?.remoteAddress,
        userAgent: req.headers["user-agent"],
      });
      
      res.json(task);
    } catch (error) {
      logger.error("Update task error", error);
      Errors.internal(res, error);
    }
  });

  api.delete("/api/tasks/:id", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const orgId = req.organization!.id;
      const id = parseInt(routeParam(req.params.id));
      
      const task = await taskFor(req, id);
      if (!task) {
        return Errors.notFound(res, "Task");
      }
      
      const user = req.user;
      const userId = user?.id || user?.id;
      
      await storage.deleteTask(id, orgId);
      
      await storage.createAuditLogEntry({
        organizationId: orgId,
        userId,
        action: "delete",
        entityType: "task",
        entityId: id,
        changes: { before: task, fields: ["deleted"] },
        ipAddress: req.ip || req.socket?.remoteAddress,
        userAgent: req.headers["user-agent"],
      });
      
      res.json({ message: "Task deleted" });
    } catch (error) {
      logger.error("Delete task error", error);
      Errors.internal(res, error);
    }
  });

  api.post("/api/tasks/:id/complete", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const orgId = req.organization!.id;
      const userId = req.user.id;
      const id = parseInt(routeParam(req.params.id));
      
      const existingTask = await taskFor(req, id);
      if (!existingTask) {
        return Errors.notFound(res, "Task");
      }
      
      const completedTask = await storage.completeTask(id, orgId);
      
      await activityLogger.logTaskCompleted(
        orgId,
        completedTask.id,
        completedTask.title,
        completedTask.entityType as any,
        completedTask.entityId ?? undefined,
        userId
      );
      
      if (completedTask.isRecurring && completedTask.recurrenceRule) {
        const nextTask = await storage.createNextRecurringTask(orgId, completedTask);
        return res.json({ completedTask, nextTask });
      }
      
      res.json({ completedTask });
    } catch (error) {
      logger.error("Complete task error", error);
      Errors.internal(res, error);
    }
  });

  api.post("/api/tasks/process-recurring", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const recurringTasksDue = await tasksVisibleTo(org.id, await leadViewerForRequest(req), await storage.getRecurringTasksDue(org.id));
      const createdTasks = [];
      
      for (const task of recurringTasksDue) {
        const nextTask = await storage.createNextRecurringTask(org.id, task);
        if (nextTask) createdTasks.push(nextTask);
      }
      
      res.json({ processed: recurringTasksDue.length, created: createdTasks });
    } catch (error) {
      logger.error("Process recurring tasks error", error);
      Errors.internal(res, error);
    }
  });

  // ============================================

}
